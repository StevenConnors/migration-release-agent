import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  activityRecord, callsFromEvents, describe, parseTrace, stepLine,
  type Activity,
} from "../bot/lib/activity.js";

export {
  activityFromEvents, activityRecord, agentActivity, callsFromEvents, describe,
  formatActivity, modelId, parseTrace, stepLine,
  type Activity, type ActivityFromEventsOptions, type Call, type Step, type TraceEvent,
} from "../bot/lib/activity.js";

// Best-effort live progress: the local runtime appends session events under
// the state root while the turn runs; the --trace file is written only at the end.
export function followSessionEvents(stateRoot: string, since: number, print: (line: string) => void) {
  let file: string | undefined;
  // Calls are in request order but can finish in any order.
  const printed = new Set<string>();
  const find = () => {
    if (!existsSync(stateRoot)) return undefined;
    const found = readdirSync(stateRoot, { recursive: true, encoding: "utf8" })
      .filter(f => /(^|[/\\])sessions[/\\]ses_[\w-]+[/\\]events\.ndjson$/.test(f))
      .map(f => path.join(stateRoot, f))
      .filter(f => statSync(f).mtimeMs >= since)
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return found[0];
  };
  const tick = () => {
    try {
      file ??= find();
      if (!file) return;
      const done = callsFromEvents(parseTrace(readFileSync(file, "utf8")))
        .filter(c => c.completed !== undefined && !printed.has(c.callId!))
        .sort((a, b) => (a.completed || 0) - (b.completed || 0));
      for (const c of done) {
        printed.add(c.callId!);
        const took = c.completed! - (c.requested ?? NaN);
        print(stepLine({ ...describe(c), ...took >= 0 ? { durationMs: Math.round(took) } : {} }, printed.size));
      }
    } catch { /* progress is cosmetic */ }
  };
  const timer = setInterval(tick, 700).unref();
  return { stop() { clearInterval(timer); tick(); return printed.size; } };
}

export type ActivityView = {
  mode: "live" | "github" | "recorded" | "imported" | "replay";
  label: string;
  record: Activity | null;
};

export type ActivityViewOptions = {
  githubLatest?: {
    pullNumber: number;
    headSha: string;
    record?: Activity | null;
  };
};

// Provenance comes from this invocation's CLI flags, never from a field inside
// an imported file. A record inside a --proposal file is shown as recorded,
// never as live or github, and only after schema validation.
export function activityView(live: boolean, file?: string, opts?: ActivityViewOptions): ActivityView {
  if (!file) return { mode: "replay", label: "Replay: no live agent trajectory", record: null };
  let record: Activity | null = null;
  try {
    const parsed = activityRecord.safeParse(JSON.parse(readFileSync(file, "utf8")).agentActivity);
    if (parsed.success) record = parsed.data;
  } catch { /* the proposal loader reports unreadable files */ }
  if (!record && opts?.githubLatest?.record) {
    const fallback = activityRecord.safeParse(opts.githubLatest.record);
    if (fallback.success) record = fallback.data;
  }
  if (live && record) return { mode: "live", label: "Live SDK turn · this invocation", record };
  if (opts?.githubLatest && record) {
    const { pullNumber, headSha } = opts.githubLatest;
    return { mode: "github", label: `GitHub SDK turn · PR #${pullNumber} @ ${headSha.slice(0, 12)}`, record };
  }
  if (record) return { mode: "recorded", label: "Recorded SDK turn · saved with this proposal file", record };
  return { mode: "imported", label: "Imported proposal: no agent trajectory in this file", record: null };
}
