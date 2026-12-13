import { z } from "zod/v4";
import agent from "../agent.js";
import { inspection } from "./proposal.js";

// Display-only record of what the SDK turn did. Never consulted when the
// runner admits SQL or computes the candidate hash.
const clip = (value: unknown, max = 160) => {
  const text = String(value ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const str = z.string().max(400);
const step = z.object({
  tool: str,
  kind: z.enum(["skill", "read", "classify", "inspect", "rehearse", "propose", "tool"]),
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
export type Step = z.infer<typeof step>;
export const modelId = typeof agent.model === "string" ? agent.model : agent.model?.id ?? "unknown";
export type Call = {
  callId?: string;
  toolName: string;
  args?: unknown;
  output?: unknown;
  isError: boolean;
  parentCallId?: string;
};
export type TraceEvent = {
  type: string;
  at?: string;
  sessionId?: string;
  turnId?: string;
  data?: any;
};
export type ActivityFromEventsOptions = {
  sessionId?: string | null;
  model?: string;
  ok?: boolean;
  replyChars?: number;
  tokens?: { input: number; output: number } | null;
};

const json = (value: unknown) => {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
};
const cited = (findings: string[]) =>
  [...new Set(findings.flatMap(f => f.match(/\bapp\/[\w./-]+(?=:\d+\b)/g) ?? []))];
const errorText = (output: unknown) =>
  clip(typeof output === "string" ? output : (output as { message?: unknown })?.message ?? "failed");

function lineCount(result: unknown): number | undefined {
  if (!result || typeof result !== "object") return undefined;
  const r = result as Record<string, unknown>;
  if (typeof r.totalLines === "number") return r.totalLines;
  if (typeof r.lineCount === "number") return r.lineCount;
  if (Array.isArray(r.lines)) return r.lines.length;
  if (typeof r.lines === "number") return r.lines;
  if (typeof r.content === "string") return r.content === "" ? 0 : r.content.split("\n").length;
  return undefined;
}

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

  if (toolName === "read_repo_file") {
    const resObj = result && typeof result === "object" ? (result as Record<string, unknown>) : undefined;
    const file = clip(resObj?.path ?? input.path ?? input.file, 120);
    const lines = lineCount(result);
    const size = !isError && typeof lines === "number" ? ` · ${lines} lines` : "";
    return {
      ...base,
      kind: "read",
      summary: `${isError ? "Could not read" : "Read"} ${file || "file"}${size}`,
      files: file ? [file] : [],
    };
  }

  if (toolName === "classify_migration") {
    const out = z.object({
      phase: z.string(),
      deployable: z.boolean(),
      statements: z.array(z.unknown()),
      migrationId: z.string().nullish(),
    }).safeParse(result);
    if (isError || !out.success) {
      return { ...base, kind: "classify", summary: isError ? errorText(output) : "Unrecognized classification output" };
    }
    const { phase, deployable, statements, migrationId } = out.data;
    const count = statements.length;
    return {
      ...base,
      kind: "classify",
      summary: `Phase ${clip(phase, 40)} · ${deployable ? "deployable" : "not deployable"} · ${count} ${count === 1 ? "statement" : "statements"}`,
      decisions: [
        `phase: ${clip(phase, 40)}`,
        `deployable: ${deployable}`,
        ...(migrationId ? [`fixture: ${clip(migrationId, 80)}`] : []),
      ],
    };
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

  if (toolName === "rehearse_migration") {
    const out = z.object({
      ok: z.boolean().optional(),
      passed: z.boolean().optional(),
      skipped: z.boolean().optional(),
      phase: z.string().optional(),
      problems: z.array(z.unknown()).optional(),
      probes: z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]).optional(),
      probeResults: z.array(z.unknown()).optional(),
      checks: z.array(z.unknown()).optional(),
    }).safeParse(result);
    const hasFields = out.success && (
      out.data.ok !== undefined ||
      out.data.passed !== undefined ||
      out.data.phase !== undefined ||
      out.data.problems !== undefined ||
      out.data.probes !== undefined ||
      out.data.probeResults !== undefined ||
      out.data.checks !== undefined
    );
    if (isError || !hasFields) {
      return { ...base, kind: "rehearse", summary: isError ? errorText(output) : "Unrecognized rehearsal output" };
    }
    const d = out.data;
    const passed = d.ok ?? d.passed ?? ((d.problems?.length ?? 0) === 0);
    const verdict = d.skipped ? "skipped" : passed ? "ok" : "failed";
    const problemCount = d.problems?.length;
    const probeCount = Array.isArray(d.probeResults)
      ? d.probeResults.length
      : Array.isArray(d.probes)
        ? d.probes.length
        : d.probes
          ? Object.keys(d.probes).length
          : undefined;
    const parts = [
      `Rehearsal ${verdict}`,
      ...(d.phase ? [`phase ${clip(d.phase, 40)}`] : []),
      ...(problemCount !== undefined ? [`${problemCount} ${problemCount === 1 ? "problem" : "problems"}`] : []),
      ...(probeCount !== undefined ? [`${probeCount} ${probeCount === 1 ? "probe" : "probes"}`] : []),
      ...(problemCount === undefined && probeCount === undefined && d.checks !== undefined ? [`${d.checks.length} checks`] : []),
    ];
    return {
      ...base,
      kind: "rehearse",
      summary: parts.join(" · "),
      decisions: [
        `status: ${verdict}`,
        ...(d.phase ? [`phase: ${clip(d.phase, 40)}`] : []),
        ...(problemCount !== undefined ? [`problems: ${problemCount}`] : []),
        ...(probeCount !== undefined ? [`probes: ${probeCount}`] : []),
      ],
    };
  }

  if (toolName === "propose_change") {
    const out = z.object({
      sql: z.string().nullable().optional(),
      findings: z.array(z.string()),
      plan: z.array(z.string()),
      signedCents: z.boolean().optional(),
      dualWrite: z.boolean().optional(),
      artifactId: z.string(),
      verdict: z.string().optional(),
    }).refine(d => typeof d.sql === "string" || typeof d.verdict === "string").safeParse(result);
    if (isError || !out.success) {
      const sql = typeof input.sql === "string" ? [`Attempted SQL: ${clip(input.sql, 200)}`] : [];
      return { ...base, kind: "propose", summary: isError ? errorText(output) : "Unrecognized proposal output", decisions: sql };
    }
    const p = out.data;
    return {
      ...base, kind: "propose",
      summary: `Staged ${p.findings.length} cited findings and a ${p.plan.length}-step plan${p.verdict ? ` · ${clip(p.verdict, 40)}` : ""}`,
      files: cited(p.findings).map(f => clip(f, 120)),
      decisions: [
        ...(p.verdict ? [`verdict: ${clip(p.verdict, 60)}`] : []),
        ...(typeof p.sql === "string" ? [`SQL: ${clip(p.sql, 200)}`] : []),
        ...(typeof p.signedCents === "boolean" ? [`signedCents: ${p.signedCents}`] : []),
        ...(typeof p.dualWrite === "boolean" ? [`dualWrite: ${p.dualWrite}`] : []),
      ],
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
          const parentCallId = typeof c.parentCallId === "string"
            ? c.parentCallId
            : typeof e.data?.parentCallId === "string"
              ? e.data.parentCallId
              : undefined;
          calls.set(c.callId, {
            callId: c.callId,
            toolName: c.toolName,
            args: c.args,
            isError: false,
            ...(parentCallId ? { parentCallId } : {}),
            requested: at,
          });
        }
      }
    } else if (e.type === "action.result" && typeof e.data?.callId === "string") {
      const c = calls.get(e.data.callId);
      if (c) {
        Object.assign(c, {
          ...(typeof e.data.toolName === "string" ? { toolName: e.data.toolName } : {}),
          output: e.data.output,
          isError: e.data.isError === true,
          completed: at,
        });
      } else if (typeof e.data.toolName === "string") {
        const parentCallId = typeof e.data.parentCallId === "string" ? e.data.parentCallId : undefined;
        calls.set(e.data.callId, {
          callId: e.data.callId,
          toolName: e.data.toolName,
          output: e.data.output,
          isError: e.data.isError === true,
          ...(parentCallId ? { parentCallId } : {}),
          completed: at,
        });
      }
    }
  }
  return [...calls.values()];
}

export function parseTrace(text: string): TraceEvent[] {
  return text.split("\n").flatMap(line => {
    try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; }
  });
}

function eventBounds(events: TraceEvent[]) {
  const start = events
    .filter(e => e.type === "turn.started" && e.at)
    .map(e => Date.parse(e.at!))
    .filter(Number.isFinite)[0];
  const end = events
    .filter(e => (e.type === "turn.completed" || e.type === "turn.failed") && e.at)
    .map(e => Date.parse(e.at!))
    .filter(Number.isFinite)
    .at(-1);
  return { start, end };
}

// Build a validated Activity record directly from a session's events.ndjson stream.
export function activityFromEvents(events: TraceEvent[], opts: ActivityFromEventsOptions = {}): Activity {
  const { start, end } = eventBounds(events);
  const steps = callsFromEvents(events).filter(c => !c.parentCallId).slice(0, 80).map(call => {
    const offset = start !== undefined && call.requested !== undefined ? call.requested - start : NaN;
    const duration = call.requested !== undefined && call.completed !== undefined ? call.completed - call.requested : NaN;
    return {
      ...describe(call),
      ...(Number.isFinite(offset) && offset >= 0 ? { offsetMs: Math.round(offset) } : {}),
      ...(Number.isFinite(duration) && duration >= 0 ? { durationMs: Math.round(duration) } : {}),
    };
  });

  let derivedOk = false;
  let derivedReply = "";
  for (const e of events) {
    if (e.type === "turn.completed") {
      derivedOk = true;
      if (typeof e.data?.result === "string" && e.data.result !== "") derivedReply = e.data.result;
    } else if (e.type === "turn.failed" || e.type === "session.failed") {
      derivedOk = false;
    } else if (
      e.type === "message.completed" &&
      e.data?.parentCallId === undefined &&
      typeof e.data?.text === "string" &&
      e.data.text !== ""
    ) {
      derivedReply = e.data.text;
    }
  }

  const usages = events
    .filter(e => e.type === "turn.completed" && e.data?.usage && typeof e.data.usage === "object")
    .map(e => e.data.usage as { inputTokens?: unknown; outputTokens?: unknown })
    .filter(u => typeof u.inputTokens === "number" || typeof u.outputTokens === "number");
  const derivedTokens = usages.length
    ? {
        input: usages.reduce((n, u) => n + (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens) ? u.inputTokens : 0), 0),
        output: usages.reduce((n, u) => n + (typeof u.outputTokens === "number" && Number.isFinite(u.outputTokens) ? u.outputTokens : 0), 0),
      }
    : null;

  const inferredSession = events.find(e => typeof e.sessionId === "string" && e.sessionId)?.sessionId ?? null;
  const sessionId = opts.sessionId !== undefined ? opts.sessionId : inferredSession;

  return activityRecord.parse({
    version: 1,
    model: clip(opts.model ?? modelId, 60),
    sessionId: sessionId ? clip(sessionId, 80) : null,
    ok: opts.ok ?? derivedOk,
    startedAt: start !== undefined ? new Date(start).toISOString() : null,
    durationMs: start !== undefined && end !== undefined && end >= start ? Math.round(end - start) : null,
    replyChars: opts.replyChars ?? derivedReply.length,
    tokens: opts.tokens !== undefined ? opts.tokens : derivedTokens,
    steps,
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
  const { start, end } = eventBounds(events);
  const steps = trajectory.turns.flatMap(t => t.toolCalls).filter(c => !c.parentCallId).slice(0, 80).map(call => {
    const t = call.callId ? timed.get(call.callId) : undefined;
    const offset = start !== undefined && t?.requested !== undefined ? t.requested - start : NaN;
    const duration = t?.requested !== undefined && t.completed !== undefined ? t.completed - t.requested : NaN;
    return {
      ...describe(call),
      ...(Number.isFinite(offset) && offset >= 0 ? { offsetMs: Math.round(offset) } : {}),
      ...(Number.isFinite(duration) && duration >= 0 ? { durationMs: Math.round(duration) } : {}),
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
