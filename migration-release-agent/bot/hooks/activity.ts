import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseGitHubPrContinuationKey } from "@grok/agent-sdk/channels/github";
import { defineHook, type HookContext } from "@grok/agent-sdk/hooks";
import type { SessionEvent } from "@grok/agent-sdk";
import { activityFromEvents, callsFromEvents, parseTrace, type TraceEvent } from "../lib/activity.js";
import {
  classificationSummary,
  proposalInput,
  validateProposal,
  validateReviewProposal,
} from "../lib/proposal.js";

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned || "unknown";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return null; }
}

function isInside(parent: string, child: string): boolean {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep);
}

async function writeJsonAtomic(filePath: string, value: unknown) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function findSessionEvents(
  stateRoot: string,
  sessionId: string,
  agentName?: string,
): Promise<{ eventsPath: string; effectiveRoot: string } | null> {
  if (!sessionId || /[/\\]/.test(sessionId) || sessionId === "." || sessionId === "..") return null;
  const root = path.resolve(stateRoot);
  const probe = async (base: string) => {
    const resolvedBase = path.resolve(base);
    if (!isInside(root, resolvedBase)) return null;
    const candidate = path.join(resolvedBase, "sessions", sessionId, "events.ndjson");
    if (!isInside(resolvedBase, candidate)) return null;
    try {
      const info = await stat(candidate);
      if (info.isFile()) return { eventsPath: candidate, effectiveRoot: resolvedBase };
    } catch { /* absent */ }
    return null;
  };

  const direct = await probe(root);
  if (direct) return direct;

  if (agentName && !/[/\\]/.test(agentName) && agentName !== "." && agentName !== "..") {
    const underAgent = await probe(path.join(root, agentName));
    if (underAgent) return underAgent;
  }

  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const nested = await probe(path.join(root, entry.name));
      if (nested) return nested;
    }
  } catch { /* unreadable root */ }
  return null;
}

async function readArtifactProposal(roots: string[], artifactId: string): Promise<Record<string, unknown> | null> {
  const encoded = encodeURIComponent(artifactId);
  for (const root of roots) {
    const contentDir = path.join(root, "artifacts", "content");
    const candidate = path.join(contentDir, encoded);
    if (!isInside(contentDir, candidate)) continue;
    try {
      const parsed = parseJson(await readFile(candidate, "utf8"));
      if (isPlainObject(parsed)) return parsed;
    } catch { /* absent or corrupt */ }
  }
  return null;
}

function appendIfMissing(events: TraceEvent[], event: SessionEvent): TraceEvent[] {
  const ev = event as TraceEvent & { seq?: number };
  const exists = events.some((e) => {
    if (e.type !== ev.type) return false;
    if (typeof ev.seq === "number" && (e as { seq?: number }).seq === ev.seq) return true;
    if (ev.at && e.at === ev.at) return true;
    return false;
  });
  return exists ? events : [...events, ev];
}

function pullNumberFrom(proposal: Record<string, unknown>, continuationKey?: string | null): number | null {
  if (typeof proposal.pullNumber === "number" && Number.isInteger(proposal.pullNumber) && proposal.pullNumber > 0) {
    return proposal.pullNumber;
  }
  if (continuationKey) {
    const parsed = parseGitHubPrContinuationKey(continuationKey);
    if (parsed && Number.isInteger(parsed.number) && parsed.number > 0) return parsed.number;
  }
  return null;
}

async function recordTurn(event: SessionEvent, ctx: HookContext) {
  const stateRoot = ctx.stateRoot;
  const sessionId = ctx.session?.id;
  if (!stateRoot || !sessionId) return;

  const found = await findSessionEvents(stateRoot, sessionId, ctx.agent?.name);
  const rawEvents = found ? parseTrace(await readFile(found.eventsPath, "utf8")) : [];
  const events = appendIfMissing(rawEvents, event);

  const activity = activityFromEvents(events, {
    sessionId,
    ok: event.type === "turn.completed",
  });

  const safeSession = safeSegment(sessionId);
  await writeJsonAtomic(path.join(stateRoot, "activity", `${safeSession}.json`), activity);

  const calls = callsFromEvents(events);
  const staged = [...calls]
    .reverse()
    .find((c) => c.toolName === "propose_change" && !c.isError && c.output !== undefined);
  if (!staged) return;

  const toolOutput = parseJson(staged.output);
  if (!isPlainObject(toolOutput)) return;

  const artifactId = typeof toolOutput.artifactId === "string" && toolOutput.artifactId.length > 0
    ? toolOutput.artifactId
    : null;

  const roots = found && found.effectiveRoot !== path.resolve(stateRoot)
    ? [stateRoot, found.effectiveRoot]
    : [stateRoot];

  let proposal = artifactId ? await readArtifactProposal(roots, artifactId) : null;
  if (!proposal) {
    const synthesized: Record<string, unknown> = { ...toolOutput };
    if (!Array.isArray(synthesized.evidence)) {
      const inspected = [...calls]
        .reverse()
        .find((c) => c.toolName === "inspect_change" && !c.isError && c.output !== undefined);
      const inspectedOut = inspected ? parseJson(inspected.output) : null;
      if (isPlainObject(inspectedOut) && Array.isArray(inspectedOut.evidence)) {
        synthesized.evidence = inspectedOut.evidence;
      }
    }
    proposal = synthesized;
  }

  // Only persist a handoff bundle if the proposal passes validation.
  if (typeof proposal.verdict === "string") {
    const parsedProposal = proposalInput.parse({
      inspectionId: proposal.inspectionId,
      verdict: proposal.verdict,
      ...(proposal.sql !== undefined ? { sql: proposal.sql } : {}),
      findings: proposal.findings,
      plan: proposal.plan,
      ...(proposal.signedCents !== undefined ? { signedCents: proposal.signedCents } : {}),
      ...(proposal.dualWrite !== undefined ? { dualWrite: proposal.dualWrite } : {}),
    });
    const parsedClassification = classificationSummary.safeParse(proposal.classification);
    if (typeof proposal.incomingSql === "string" && parsedClassification.success) {
      await validateReviewProposal(parsedProposal, {
        incomingSql: proposal.incomingSql,
        incomingClassification: parsedClassification.data,
        legacyContract: {},
      });
    }
  } else {
    validateProposal(proposal);
  }

  const channel = ctx.channel?.id || ctx.session.channelId || "unknown";
  const pullNumber = pullNumberFrom(proposal, ctx.session.continuationKey);
  const headSha = typeof proposal.headSha === "string" ? proposal.headSha : null;
  const bundle = {
    ...proposal,
    agentActivity: activity,
    handoff: {
      channel,
      sessionId,
      artifactId,
      recordedAt: new Date().toISOString(),
    },
  };

  const handoffsDir = path.join(stateRoot, "handoffs");
  const safeKey = channel === "github" && pullNumber !== null && headSha
    ? safeSegment(`pr-${pullNumber}-${headSha.slice(0, 12)}-${sessionId}`)
    : safeSegment(`${channel}-${sessionId}`);
  await writeJsonAtomic(path.join(handoffsDir, `${safeKey}.json`), bundle);

  if (channel === "github") {
    await writeJsonAtomic(path.join(handoffsDir, "latest-github.json"), bundle);
    if (pullNumber !== null) {
      await writeJsonAtomic(path.join(handoffsDir, `latest-pr-${pullNumber}.json`), bundle);
    }
  }
}

export default defineHook({
  events: {
    async "turn.completed"(event, ctx) {
      try {
        await recordTurn(event, ctx);
      } catch {
        // Observe-only hook: never disrupt a session on persistence failure.
      }
    },
    async "turn.failed"(event, ctx) {
      try {
        await recordTurn(event, ctx);
      } catch {
        // Observe-only hook: never disrupt a session on persistence failure.
      }
    },
  },
});
