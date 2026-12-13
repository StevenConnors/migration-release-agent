import * as z from "zod/v4";
import { parseGitHubPrContinuationKey } from "@grok/agent-sdk/channels/github";
import { defineHook, type HookContext } from "@grok/agent-sdk/hooks";
import {
  getMigrationPaths,
  publishGitHubFeedback,
  reviewFeedbackSchema,
  type FeedbackGitHubClient,
} from "../lib/github-feedback.js";
import { repository as defaultRepository } from "../lib/proposal.js";

const storedInspectionSchema = z.object({
  pin: z.object({
    pullNumber: z.number().int().positive(),
    baseSha: z.string(),
    headSha: z.string(),
  }).nullable(),
  incomingSql: z.string().optional(),
  evidence: z.array(z.object({
    path: z.string(),
    lines: z.array(z.object({ line: z.number(), text: z.string() })),
  })),
});

type DedupeRecord = {
  artifactId: string | null;
  commentId: number | null;
  postedAt: string;
};

function isDuplicatePost(existing: unknown, artifactId: string | null): boolean {
  if (!existing) return false;
  if (typeof existing === "string") return existing === (artifactId ?? "");
  if (typeof existing === "object" && "artifactId" in existing) {
    return (existing as { artifactId?: string | null }).artifactId === artifactId;
  }
  return false;
}

function recoverIncomingSqlFromInspection(
  evidence: Array<{ path: string; lines: Array<{ line: number; text: string }> }>,
  migrationPaths: string[],
): string | undefined {
  if (migrationPaths.length !== 1) return undefined;
  const entry = evidence.find((item) => item.path === migrationPaths[0]);
  if (!entry || entry.lines.length === 0) return undefined;
  return `${entry.lines.map((line) => line.text).join("\n")}\n`;
}

export async function handleTurnCompleted(_event: unknown, ctx: HookContext): Promise<void> {
  if (process.env.GITHUB_POST_REVIEW !== "1") return;
  if (ctx.channel.id !== "github") return;
  if (ctx.session.purpose === "eval" || ctx.session.dryRun === true) return;

  const rawProposal = await ctx.host.kv.get(`proposal:${ctx.session.id}`);
  if (!rawProposal || typeof rawProposal !== "object") return;

  const record = rawProposal as Record<string, unknown>;
  let artifactId = typeof record.artifactId === "string" && record.artifactId.length > 0
    ? record.artifactId
    : undefined;

  if (!artifactId && typeof ctx.artifacts?.list === "function") {
    try {
      const tagged = await ctx.artifacts.list({
        kind: "migration-proposal",
        sessionId: ctx.session.id,
      });
      if (tagged.length > 0) artifactId = tagged[0].id;
    } catch {
      // Fall back gracefully without an artifactId.
    }
  }

  const priorInspection = storedInspectionSchema.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
  const inspectedPin = priorInspection.success ? priorInspection.data.pin : null;

  const candidatePaths = getMigrationPaths({
    migrationPath: typeof record.migrationPath === "string" ? record.migrationPath : undefined,
    migrationPaths: Array.isArray(record.migrationPaths)
      ? record.migrationPaths.filter((p): p is string => typeof p === "string")
      : undefined,
  });

  const incomingSql = typeof record.incomingSql === "string"
    ? record.incomingSql
    : priorInspection.success
      ? priorInspection.data.incomingSql ??
        recoverIncomingSqlFromInspection(priorInspection.data.evidence, candidatePaths)
      : undefined;

  const parsed = reviewFeedbackSchema.safeParse({
    ...record,
    incomingSql,
    artifactId: artifactId ?? null,
    sessionId: typeof record.sessionId === "string" ? record.sessionId : ctx.session.id,
  });
  if (!parsed.success) {
    console.warn(`[github-feedback] Skipping session ${ctx.session.id}: staged proposal is incomplete or not PR-pinned.`);
    return;
  }

  const review = parsed.data;
  if (review.repository !== defaultRepository) {
    console.warn(`[github-feedback] Skipping PR #${review.pullNumber}: unexpected repository ${review.repository}.`);
    return;
  }

  const continuationKey = ctx.session.continuationKey ?? ctx.channel.continuationToken ?? null;
  if (continuationKey) {
    const ref = parseGitHubPrContinuationKey(continuationKey);
    if (!ref || ref.host || `${ref.owner}/${ref.repo}` !== review.repository || ref.number !== review.pullNumber) {
      console.warn(`[github-feedback] Skipping PR #${review.pullNumber}: pin does not match session continuation.`);
      return;
    }
  }

  if (
    inspectedPin &&
    (inspectedPin.pullNumber !== review.pullNumber ||
      inspectedPin.baseSha !== review.baseSha ||
      inspectedPin.headSha !== review.headSha)
  ) {
    console.warn(`[github-feedback] Skipping PR #${review.pullNumber}: proposal pin does not match inspection pin.`);
    return;
  }

  const dedupeKey = `feedback-posted:${review.pullNumber}:${review.headSha}`;
  const dedupeArtifactId = review.artifactId ?? null;
  const alreadyPosted = await ctx.host.kv.get(dedupeKey);
  if (isDuplicatePost(alreadyPosted, dedupeArtifactId)) {
    console.log(`[github-feedback] Already posted review for PR #${review.pullNumber} @ ${review.headSha.slice(0, 8)}; skipping.`);
    return;
  }

  try {
    const gh = await ctx.host.github.getOctokit();
    const result = await publishGitHubFeedback(gh as unknown as FeedbackGitHubClient, review);
    const dedupeRecord: DedupeRecord = {
      artifactId: dedupeArtifactId,
      commentId: result.commentId,
      postedAt: new Date().toISOString(),
    };
    await ctx.host.kv.put(dedupeKey, dedupeRecord);
    console.log(
      `[github-feedback] ${result.action} PR #${review.pullNumber} comment (${result.verdict}, head=${review.headSha.slice(0, 8)}, inline=${result.inlineSuggestion})`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[github-feedback] Failed to publish review for PR #${review.pullNumber}: ${message}`);
  }
}

export default defineHook({
  events: {
    "turn.completed": handleTurnCompleted,
  },
});
