import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import agent from "../bot/agent.js";
import { inspection } from "../bot/lib/proposal.js";

// Display-only record of what the SDK turn did. Never consulted when the
// runner admits SQL or computes the candidate hash.
const clip = (value: unknown, max = 160) => {
  const text = String(value ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const str = z.string().max(400);
const step = z.object({
  tool: str,
  kind: z.enum(["skill", "read", "inspect", "propose", "tool"]),
  status: z.enum(["ok", "error"]),
  offsetMs: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  summary: str,
  files: z.array(str).max(40),
  decisions: z.array(str).max(12),
  artifactId: str.optional(),
});
export const activityRecord = z.object({
  version: z.literal(1),
  model: str,
  sessionId: str.nullable(),
  ok: z.boolean(),
  startedAt: str.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  replyChars: z.number().int().nonnegative(),
  tokens: z.object({ input: z.number(), output: z.number() }).nullable(),
  steps: z.array(step).max(80),
});
export type Activity = z.infer<typeof activityRecord>;
export const modelId = typeof agent.model === "string" ? agent.model : agent.model?.id ?? "unknown";
export type Step = z.infer<typeof step>;
type Call = { callId?: string; toolName: string; args?: unknown; output?: unknown; isError: boolean };
type TraceEvent = { type: string; at?: string; data?: any };

const json = (value: unknown) => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
};
const cited = (findings: string[]) =>
  [...new Set(findings.flatMap(f => f.match(/\bapp\/[\w./-]+(?=:\d+\b)/g) ?? []))];
const errorText = (output: unknown) =>
  clip(typeof output === "string" ? output : (output as { message?: unknown })?.message ?? "failed");

export function describe({ toolName, args, output, isError }: Call): Step {
  const status: Step["status"] = isError ? "error" : "ok";
  const base = { tool: clip(toolName, 60), status, files: [] as string[], decisions: [] as string[] };
  const input = (json(args) ?? {}) as Record<string, unknown>;
  const result = json(output);
  if (toolName === "read" || toolName === "Read") {
    const file = clip(input.path, 120);
    const skill = file.match(/skills\/([\w-]+)(?:\/SKILL)?\.md$/i)?.[1];
    const lines = (result as { totalLines?: unknown })?.totalLines;
    const size = !isError && typeof lines === "number" ? ` · ${lines} lines` : "";
    return skill
      ? { ...base, kind: "skill", summary: `${isError ? "Could not load" : "Loaded"} skill ${skill}${size}`, files: [file] }
      : { ...base, kind: "read", summary: `${isError ? "Could not read" : "Read"} ${file || "file"}${size}`, files: file ? [file] : [] };
  }
  if (toolName === "inspect_change") {
    const parsed = inspection.extend({ source: z.string().optional() }).safeParse(result);
    if (isError || !parsed.success) return { ...base, kind: "inspect", summary: isError ? errorText(output) : "Unrecognized inspection output" };
    const { evidence, inspectionId, source, pin } = parsed.data;
    const lines = evidence.reduce((n, e) => n + e.lines.length, 0);
    return {
      ...base, kind: "inspect",
      summary: `${evidence.length} evidence files · ${lines} numbered lines · ${clip(source ?? "unknown source", 60)}`,
      files: evidence.map(e => clip(e.path, 120)),
      decisions: [`inspectionId ${clip(inspectionId.slice(0, 12))}`, ...pin ? [`PR #${pin.pullNumber} @ ${pin.headSha.slice(0, 12)}`] : []],
    };
  }
  if (toolName === "propose_change") {
    const out = z.object({
      sql: z.string(), findings: z.array(z.string()), plan: z.array(z.string()),
      signedCents: z.boolean(), dualWrite: z.boolean(), artifactId: z.string(),
    }).safeParse(result);
    if (isError || !out.success) {
      const sql = typeof input.sql === "string" ? [`Attempted SQL: ${clip(input.sql, 200)}`] : [];
      return { ...base, kind: "propose", summary: isError ? errorText(output) : "Unrecognized proposal output", decisions: sql };
    }
    const p = out.data;
    return {
      ...base, kind: "propose",
      summary: `Staged ${p.findings.length} cited findings and a ${p.plan.length}-step plan`,
      files: cited(p.findings).map(f => clip(f, 120)),
      decisions: [`SQL: ${clip(p.sql, 200)}`, `signedCents: ${p.signedCents}`, `dualWrite: ${p.dualWrite}`],
      artifactId: clip(p.artifactId, 80),
    };
  }
  return { ...base, kind: "tool", summary: isError ? errorText(output) : `Called ${clip(toolName, 60)}` };
}

// Pair each requested call with its result. Timings are host event times.
export function callsFromEvents(events: TraceEvent[]) {
  const calls = new Map<string, Call & { requested?: number; completed?: number }>();
  for (const e of events) {
    const at = e.at ? Date.parse(e.at) : NaN;
    if (e.type === "actions.requested" && Array.isArray(e.data?.calls)) {
      for (const c of e.data.calls) {
        if (typeof c?.callId === "string" && typeof c.toolName === "string" && !calls.has(c.callId)) {
          calls.set(c.callId, { callId: c.callId, toolName: c.toolName, args: c.args, isError: false, requested: at });
        }
      }
    } else if (e.type === "action.result" && typeof e.data?.callId === "string") {
      const c = calls.get(e.data.callId);
      if (c) Object.assign(c, { output: e.data.output, isError: e.data.isError === true, completed: at });
    }
  }
  return [...calls.values()];
}

export function parseTrace(text: string): TraceEvent[] {
  return text.split("\n").flatMap(line => {
    try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; }
  });
}

const turnCall = z.object({
  callId: z.string().optional(), toolName: z.string(), args: z.unknown(), output: z.unknown(),
  isError: z.boolean(), parentCallId: z.string().optional(),
});
const runResult = z.object({
  sessionId: z.string().nullish(),
  trajectory: z.object({
    ok: z.boolean(),
    finalText: z.string().optional(),
    turns: z.array(z.object({
      toolCalls: z.array(turnCall),
      usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }).partial().optional(),
    })),
  }),
});

// Returns null rather than throwing: a missing timeline must never block review.
export function agentActivity(result: unknown, events: TraceEvent[] = [], model = modelId): Activity | null {
  const parsed = runResult.safeParse(result);
  if (!parsed.success) return null;
  const { sessionId, trajectory } = parsed.data;
  const timed = new Map(callsFromEvents(events).map(c => [c.callId, c]));
  const time = (type: string, pick: (a: number[]) => number | undefined) =>
    pick(events.filter(e => e.type === type && e.at).map(e => Date.parse(e.at!)).filter(Number.isFinite));
  const start = time("turn.started", a => a[0]);
  const end = time("turn.completed", a => a.at(-1)) ?? time("turn.failed", a => a.at(-1));
  const steps = trajectory.turns.flatMap(t => t.toolCalls).filter(c => !c.parentCallId).slice(0, 80).map(call => {
    const t = call.callId ? timed.get(call.callId) : undefined;
    const offset = start !== undefined && t?.requested !== undefined ? t.requested - start : NaN;
    const duration = t?.requested !== undefined && t.completed !== undefined ? t.completed - t.requested : NaN;
    return {
      ...describe(call),
      ...offset >= 0 ? { offsetMs: Math.round(offset) } : {},
      ...duration >= 0 ? { durationMs: Math.round(duration) } : {},
    };
  });
  const usage = trajectory.turns.map(t => t.usage).filter(u => u !== undefined);
  return activityRecord.parse({
    version: 1,
    model: clip(model, 60),
    sessionId: sessionId ? clip(sessionId, 80) : null,
    ok: trajectory.ok,
    startedAt: start !== undefined ? new Date(start).toISOString() : null,
    durationMs: start !== undefined && end !== undefined && end >= start ? Math.round(end - start) : null,
    replyChars: (trajectory.finalText ?? "").length,
    tokens: usage.length
      ? { input: usage.reduce((n, u) => n + (u.inputTokens ?? 0), 0), output: usage.reduce((n, u) => n + (u.outputTokens ?? 0), 0) }
      : null,
    steps,
  });
}

const seconds = (ms?: number | null) => ms == null ? "" : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;

export function stepLine(s: Step, n: number) {
  const count = s.kind === "inspect" && s.status === "ok" ? ` ${s.files.length} files` : s.artifactId ? ` artifact ${s.artifactId}` : "";
  const took = s.durationMs ? ` (${seconds(s.durationMs)})` : "";
  return `[agent] ${String(n).padStart(2, "0")} ${s.tool} ${s.status === "ok" ? "✓" : "✗"}${count}${took} · ${s.summary}`;
}

export function formatActivity(a: Activity) {
  return [
    `[agent] ${a.model} · ${a.steps.length} tool calls · ${seconds(a.durationMs) || "duration n/a"} · reply ${a.replyChars} chars`,
    ...a.steps.map((s, i) => stepLine(s, i + 1)),
  ].join("\n");
}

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

export type ActivityView = { mode: "live" | "recorded" | "imported" | "replay"; label: string; record: Activity | null };

// Provenance comes from this invocation. A record inside an imported file is
// shown as recorded, never as live, and only after schema validation.
export function activityView(live: boolean, file?: string): ActivityView {
  if (!file) return { mode: "replay", label: "Replay: no live agent trajectory", record: null };
  let record: Activity | null = null;
  try {
    const parsed = activityRecord.safeParse(JSON.parse(readFileSync(file, "utf8")).agentActivity);
    if (parsed.success) record = parsed.data;
  } catch { /* the proposal loader reports unreadable files */ }
  if (live && record) return { mode: "live", label: "Live SDK turn · this invocation", record };
  if (record) return { mode: "recorded", label: "Recorded SDK turn · saved with this proposal file", record };
  return { mode: "imported", label: "Imported proposal: no agent trajectory in this file", record: null };
}
