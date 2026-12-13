import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { activityFromEvents, activityRecord, parseTrace, type Activity } from "../bot/lib/activity.js";
import { appSource } from "../bot/lib/app-source.js";
import { validateProposal } from "../bot/lib/proposal.js";

export type LatestHandoffOptions = {
  stateRoot?: string;
  repository?: string;
  pullNumber?: number;
  baseSha?: string;
  headSha?: string;
};

export type ResolvedHandoff = {
  file: string;
  source: "handoff" | "artifact";
  activity: Activity | null;
  sessionId: string | null;
  artifactId: string | null;
  pullNumber: number;
  headSha: string;
};

type ExpectedRevision = {
  repository: string;
  pullNumber: number;
  baseSha: string;
  headSha: string;
};

type StaleInfo = {
  repository?: unknown;
  pullNumber?: unknown;
  baseSha?: unknown;
  headSha?: unknown;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isSafeSegment(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && !/[/\\]/.test(value);
}

function resolveAgentStateRoot(stateRoot: string): string {
  const resolved = path.resolve(stateRoot);
  if (existsSync(path.join(resolved, "handoffs")) || existsSync(path.join(resolved, "artifacts"))) {
    return resolved;
  }
  const nested = path.join(resolved, "migration-release-agent");
  if (existsSync(path.join(nested, "handoffs")) || existsSync(path.join(nested, "artifacts"))) {
    return nested;
  }
  return resolved;
}

function loadSessionActivity(root: string, sessionId: string | null): Activity | null {
  if (!sessionId || !isSafeSegment(sessionId)) return null;

  const activityFile = path.join(root, "activity", `${sessionId}.json`);
  if (existsSync(activityFile)) {
    const parsed = activityRecord.safeParse(readJson(activityFile));
    if (parsed.success) return parsed.data;
  }

  const eventsFile = path.join(root, "sessions", sessionId, "events.ndjson");
  if (existsSync(eventsFile)) {
    try {
      const events = parseTrace(readFileSync(eventsFile, "utf8"));
      if (events.length > 0) return activityFromEvents(events, { sessionId });
    } catch { /* ignore unreadable session log */ }
  }

  return null;
}

function checkRevision(
  raw: unknown,
  expected: ExpectedRevision,
): { ok: true } | { ok: false; reason: "invalid" | "playground" | "stale"; found?: StaleInfo } {
  if (!isPlainObject(raw)) return { ok: false, reason: "invalid" };
  try {
    validateProposal(raw);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (raw.signedCents !== true || raw.dualWrite !== true) {
    return { ok: false, reason: "invalid" };
  }
  if (raw.source === "playground" || (raw.pullNumber == null && raw.headSha == null)) {
    return { ok: false, reason: "playground" };
  }
  if (
    raw.repository !== expected.repository ||
    raw.pullNumber !== expected.pullNumber ||
    raw.baseSha !== expected.baseSha ||
    raw.headSha !== expected.headSha
  ) {
    return {
      ok: false,
      reason: "stale",
      found: {
        repository: raw.repository,
        pullNumber: raw.pullNumber,
        baseSha: raw.baseSha,
        headSha: raw.headSha,
      },
    };
  }
  return { ok: true };
}

function compareArtifactRowsNewest(
  a: { updatedAt?: string; createdAt?: string; id: string },
  b: { updatedAt?: string; createdAt?: string; id: string },
): number {
  const au = a.updatedAt ?? "";
  const bu = b.updatedAt ?? "";
  if (au !== bu) return au < bu ? 1 : -1;
  const ac = a.createdAt ?? "";
  const bc = b.createdAt ?? "";
  if (ac !== bc) return ac < bc ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function formatStale(found: StaleInfo): string {
  const repoPart = typeof found.repository === "string" ? `${found.repository} ` : "";
  const prPart = typeof found.pullNumber === "number" ? `PR #${found.pullNumber}` : "PR ?";
  const shaPart = typeof found.headSha === "string" ? found.headSha.slice(0, 12) : "unknown sha";
  return `${repoPart}${prPart} @ ${shaPart}`;
}

export function resolveLatestGitHubHandoff(opts: LatestHandoffOptions = {}): ResolvedHandoff {
  const root = resolveAgentStateRoot(opts.stateRoot ?? path.resolve(".agent-serve/migration-release-agent"));
  const expected: ExpectedRevision = {
    repository: opts.repository ?? appSource.repository,
    pullNumber: opts.pullNumber ?? appSource.pullNumber,
    baseSha: opts.baseSha ?? appSource.baseSha,
    headSha: opts.headSha ?? appSource.headSha,
  };
  const stale: StaleInfo[] = [];

  // 1. Prefer validated handoff bundles written by bot/hooks/activity.ts.
  const handoffCandidates = [
    path.join(root, "handoffs", `latest-pr-${expected.pullNumber}.json`),
    path.join(root, "handoffs", "latest-github.json"),
  ];
  for (const file of handoffCandidates) {
    if (!existsSync(file)) continue;
    const data = readJson(file);
    const check = checkRevision(data, expected);
    if (check.ok) {
      const obj = data as Record<string, unknown>;
      const handoff = isPlainObject(obj.handoff) ? obj.handoff : null;
      const sessionId = typeof handoff?.sessionId === "string" ? handoff.sessionId : null;
      const artifactId = typeof handoff?.artifactId === "string"
        ? handoff.artifactId
        : typeof obj.artifactId === "string"
          ? obj.artifactId
          : null;
      const embedded = activityRecord.safeParse(obj.agentActivity);
      const activity = embedded.success ? embedded.data : loadSessionActivity(root, sessionId);
      return {
        file,
        source: "handoff",
        activity,
        sessionId,
        artifactId,
        pullNumber: expected.pullNumber,
        headSha: expected.headSha,
      };
    }
    if (check.reason === "stale" && check.found) stale.push(check.found);
  }

  // 2. Fallback: scan tagged migration-proposal artifacts and attach session activity.
  const artifactsDir = path.join(root, "artifacts");
  if (existsSync(artifactsDir)) {
    const rows: Array<{ id: string; sessionId?: string; updatedAt?: string; createdAt?: string }> = [];
    for (const name of readdirSync(artifactsDir)) {
      if (name.startsWith(".") || !name.endsWith(".json")) continue;
      const row = readJson(path.join(artifactsDir, name));
      if (isPlainObject(row) && row.kind === "migration-proposal" && typeof row.id === "string") {
        rows.push({
          id: row.id,
          sessionId: typeof row.sessionId === "string" ? row.sessionId : undefined,
          updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : undefined,
          createdAt: typeof row.createdAt === "string" ? row.createdAt : undefined,
        });
      }
    }
    rows.sort(compareArtifactRowsNewest);

    const contentDir = path.join(artifactsDir, "content");
    for (const row of rows) {
      const encodedPath = path.join(contentDir, encodeURIComponent(row.id));
      const rawPath = isSafeSegment(row.id) ? path.join(contentDir, row.id) : encodedPath;
      const contentPath = existsSync(encodedPath) ? encodedPath : existsSync(rawPath) ? rawPath : null;
      if (!contentPath) continue;
      const payload = readJson(contentPath);
      const check = checkRevision(payload, expected);
      if (check.ok) {
        const obj = payload as Record<string, unknown>;
        const embedded = activityRecord.safeParse(obj.agentActivity);
        const sessionId = row.sessionId ?? null;
        const activity = embedded.success ? embedded.data : loadSessionActivity(root, sessionId);
        return {
          file: contentPath,
          source: "artifact",
          activity,
          sessionId,
          artifactId: row.id,
          pullNumber: expected.pullNumber,
          headSha: expected.headSha,
        };
      }
      if (check.reason === "stale" && check.found) stale.push(check.found);
    }
  }

  const serveCmd = `npx agent-sdk serve --dir . --cursor-events --repo ${expected.repository}`;
  if (stale.length > 0) {
    throw new Error(
      `No matching GitHub SDK review for ${expected.repository} PR #${expected.pullNumber} @ ${expected.headSha.slice(0, 12)}: ` +
      `found stale or mismatched review (${formatStale(stale[0])}). ` +
      `Start the local GitHub listener to review the pinned PR: ${serveCmd}`,
    );
  }
  throw new Error(
    `No GitHub SDK review found for ${expected.repository} PR #${expected.pullNumber} @ ${expected.headSha.slice(0, 12)} under ${root}. ` +
    `Start the local GitHub listener with: ${serveCmd}`,
  );
}
