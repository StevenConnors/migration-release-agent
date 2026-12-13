import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { createMemoryKv } from "@grok/agent-sdk/kv";
import type { ToolContext, ToolDefinition } from "@grok/agent-sdk/tools";
import type { ZodType } from "zod/v4";
import { migrationPath, sources, validateProposal } from "../bot/lib/proposal.js";
import inspect from "../bot/tools/inspect_change.js";
import propose from "../bot/tools/propose_change.js";
import {
  activityFromEvents, activityView, agentActivity, callsFromEvents, describe,
  followSessionEvents, formatActivity, modelId, parseTrace,
} from "../scripts/activity.js";
import { candidate as handoff, fromTrajectory } from "../scripts/candidate.js";

const proposal = {
  sql: "ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
  signedCents: true,
  dualWrite: true,
  findings: [
    "app/db/schema.sql:4 exceeds the integer range at app/migrations/invoice-cents.sql:1 after conversion.",
    "app/migrations/invoice-cents.sql:2 blocks credits from app/services/legacy-queries.mjs:27 on backfill.",
    "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 share app/services/http.mjs:3.",
  ],
  plan: ["Expand; enable both writers.", "Backfill, verify parity, switch reads. Revert reads on divergence."],
};
const hostile = "<img src=x onerror=alert(1)>\n";

async function call(tool: ToolDefinition, ctx: ToolContext, input: unknown = {}) {
  return tool.execute!((tool.inputSchema as ZodType).parse(input) as never, ctx);
}

// A real inspection and proposal from the tools, wrapped like `agent-sdk run --json`.
async function liveRun() {
  const ctx = {
    session: { id: "one", channelId: "http" },
    host: { kv: createMemoryKv() },
    artifacts: { tag: async () => ({ id: "art_123" }) },
  } as unknown as ToolContext;
  const inspected = await call(inspect, ctx) as { inspectionId: string };
  const staged = await call(propose, ctx, { ...proposal, inspectionId: inspected.inspectionId });
  const toolCalls = [
    { callId: "c1", toolName: "read", args: { path: "/agent/skills/expand-contract/SKILL.md" }, output: { content: "…", totalLines: 21 }, isError: false },
    { callId: "c2", toolName: "read", args: { path: hostile }, output: { message: "error" }, isError: true },
    { callId: "c3", toolName: "inspect_change", args: {}, output: inspected, isError: false },
    { callId: "c4", toolName: "propose_change", args: { sql: "ALTER TABLE invoices ADD COLUMN amount_cents integer;" },
      output: `Tool "propose_change" failed: Unsupported SQL ${hostile}`, isError: true },
    { callId: "c5", toolName: "propose_change", args: {}, output: JSON.stringify(staged), isError: false },
  ];
  const result = {
    ok: true, sessionId: "ses_abc",
    trajectory: {
      ok: true, finalText: "Staged artifact art_123.",
      turns: [{ toolCalls, usage: { inputTokens: 1000, outputTokens: 200 } }],
    },
  };
  const t0 = Date.parse("2026-12-13T09:00:00.000Z");
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const events = [
    { type: "turn.started", at: at(0), data: {} },
    ...toolCalls.flatMap((c, i) => [
      { type: "actions.requested", at: at(1000 * (i + 1)), data: { calls: [{ callId: c.callId, toolName: c.toolName, args: c.args }] } },
      { type: "action.result", at: at(1000 * (i + 1) + 250), data: { callId: c.callId, toolName: c.toolName, output: c.output, isError: c.isError } },
    ]),
    { type: "turn.completed", at: at(9000), data: {} },
  ];
  return { result, events, staged };
}

test("activity lists every tool call in order with host-derived summaries and timings", async () => {
  const { result, events } = await liveRun();
  const a = agentActivity(result, parseTrace(events.map(e => JSON.stringify(e)).join("\n") + "\nnot json\n"))!;
  assert.equal(a.model, modelId);
  assert.equal(a.model, "grok-4.7");
  assert.equal(a.sessionId, "ses_abc");
  assert.equal(a.durationMs, 9000);
  assert.equal(a.startedAt, "2026-12-13T09:00:00.000Z");
  assert.deepEqual(a.tokens, { input: 1000, output: 200 });
  assert.equal(a.replyChars, "Staged artifact art_123.".length);
  assert.deepEqual(a.steps.map(s => [s.tool, s.kind, s.status]), [
    ["read", "skill", "ok"], ["read", "read", "error"], ["inspect_change", "inspect", "ok"],
    ["propose_change", "propose", "error"], ["propose_change", "propose", "ok"],
  ]);
  assert.deepEqual(a.steps.map(s => [s.offsetMs, s.durationMs]), [[1000, 250], [2000, 250], [3000, 250], [4000, 250], [5000, 250]]);
  const [skill, , inspected, rejected, staged] = a.steps;
  assert.match(skill.summary, /Loaded skill expand-contract · 21 lines/);
  assert.deepEqual(inspected.files, [migrationPath, ...sources]);
  assert.match(inspected.summary, /^6 evidence files · \d+ numbered lines · local playground scenario$/);
  assert.match(rejected.summary, /Unsupported SQL/);
  assert.deepEqual(rejected.decisions, ["Attempted SQL: ALTER TABLE invoices ADD COLUMN amount_cents integer;"]);
  assert.equal(staged.artifactId, "art_123");
  assert.deepEqual(staged.decisions, [
    "verdict: changes_requested",
    "SQL: ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
    "signedCents: true",
    "dualWrite: true",
  ]);
  assert.deepEqual(new Set(staged.files), new Set([migrationPath, ...sources]));
  for (const s of a.steps) assert.doesNotMatch(JSON.stringify(s), /\\n/);
  const text = formatActivity(a).split("\n");
  assert.match(text[0], /grok-4\.7 · 5 tool calls · 9\.0s/);
  assert.match(text[3], /^\[agent\] 03 inspect_change ✓ 6 files \(250ms\)/);
  assert.match(text[5], /propose_change ✓ artifact art_123/);
});

test("activity without trace events keeps order but omits timings; missing trajectories yield nothing", async () => {
  const { result, events } = await liveRun();
  const a = agentActivity(result)!;
  assert.equal(a.steps.length, 5);
  assert.equal(a.durationMs, null);
  assert.ok(a.steps.every(s => s.offsetMs === undefined && s.durationMs === undefined));
  for (const missing of [undefined, null, "", {}, { ok: false, error: { code: "failed" } }, { trajectory: { turns: "x" } }]) {
    assert.equal(agentActivity(missing), null);
  }
  const calls = callsFromEvents(events.filter(e => e.type !== "action.result"));
  assert.ok(calls.every(c => c.completed === undefined));
});

test("live progress follows the session event log under the state root without repeating steps", async t => {
  const { events } = await liveRun();
  const root = mkdtempSync(join(tmpdir(), "state-"));
  t.after(() => rmSync(root, { recursive: true }));
  const dir = join(root, "migration-release-agent", "sessions", "ses_abc");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "events.ndjson");
  const lines: string[] = [];
  const follow = followSessionEvents(root, Date.now() - 1000, line => lines.push(line));
  t.after(() => follow.stop());
  writeFileSync(log, events.slice(0, 7).map(e => JSON.stringify(e) + "\n").join("") + '{"type":"action.res');
  await new Promise(resolve => setTimeout(resolve, 900));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^\[agent\] 01 read ✓ \(250ms\) · Loaded skill expand-contract/);
  assert.match(lines[1], /^\[agent\] 02 read ✗ \(250ms\) · Could not read <img/);
  assert.match(lines[2], /^\[agent\] 03 inspect_change ✓ 6 files \(250ms\)/);
  writeFileSync(log, events.map(e => JSON.stringify(e) + "\n").join(""));
  assert.equal(follow.stop(), 5);
  assert.equal(lines.length, 5);
  assert.match(lines[4], /^\[agent\] 05 propose_change ✓ artifact art_123/);
  assert.equal(followSessionEvents(join(root, "missing"), 0, () => assert.fail()).stop(), 0);
});

test("live progress prints parallel tools once each when a later request finishes first", async t => {
  const root = mkdtempSync(join(tmpdir(), "state-"));
  t.after(() => rmSync(root, { recursive: true }));
  const dir = join(root, "sessions", "ses_par");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "events.ndjson");
  const read = (callId: string, path: string) => ({ callId, toolName: "read", args: { path } });
  const result = (callId: string, at: string) => ({
    type: "action.result", at, data: { callId, output: { totalLines: 1 }, isError: false },
  });
  const requested = {
    type: "actions.requested", at: "2026-12-13T09:00:01.000Z",
    data: { calls: [read("a", "app/db/schema.sql"), read("b", "app/services/http.mjs")] },
  };
  const write = (events: unknown[]) => writeFileSync(log, events.map(e => JSON.stringify(e) + "\n").join(""));
  const lines: string[] = [];
  const follow = followSessionEvents(root, Date.now() - 1000, line => lines.push(line));
  t.after(() => follow.stop());
  write([requested, result("b", "2026-12-13T09:00:01.100Z")]);
  await new Promise(resolve => setTimeout(resolve, 900));
  write([requested, result("b", "2026-12-13T09:00:01.100Z"), result("a", "2026-12-13T09:00:01.400Z")]);
  assert.equal(follow.stop(), 2);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^\[agent\] 01 read ✓ \(100ms\) · Read app\/services\/http\.mjs/);
  assert.match(lines[1], /^\[agent\] 02 read ✓ \(400ms\) · Read app\/db\/schema\.sql/);
});

test("console escapes hostile strings from the record and labels replay without a timeline", async () => {
  const html = readFileSync(new URL("../scripts/review.html", import.meta.url), "utf8");
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  const ctx = vm.createContext({
    document: { getElementById: () => ({}), querySelectorAll: () => [] },
    fetch: async () => ({ ok: false, json: async () => ({ error: "offline" }) }),
  });
  vm.runInContext(script, ctx);
  const { result, events } = await liveRun();
  const record = agentActivity(result, events)!;
  record.model = hostile;
  const panel = ctx.activityPanel({ mode: "live", label: "Live SDK turn", record }, "incoming") as string;
  assert.doesNotMatch(panel, /<img/);
  assert.match(panel, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(panel, /<details class="activity" id="activity" open>/);
  assert.match(panel, /inspect_change[\s\S]*propose_change/);
  assert.match(panel, /<code>app\/db\/schema\.sql<\/code>/);
  const replay = ctx.activityPanel(activityView(false), "reviewed") as string;
  assert.match(replay, /Replay: no live agent trajectory/);
  assert.doesNotMatch(replay, /timeline| open/);
  const ghPanel = ctx.activityPanel({
    mode: "github",
    label: "GitHub SDK turn · PR #2 @ 6bae87536327",
    record: {
      ...record,
      steps: [
        describe({
          toolName: "classify_migration",
          args: { fixture: "expand-amount-cents" },
          output: { phase: "expand", deployable: true, statements: [{ kind: "expand" }], migrationId: "expand-amount-cents" },
          isError: false,
        }),
        describe({
          toolName: "rehearse_migration",
          args: {},
          output: { ok: false, phase: "expand", problems: ["credit rejected", "int4 overflow"], probes: { credit: "fail", overflow: "fail" } },
          isError: false,
        }),
      ],
    },
  }, "incoming") as string;
  assert.match(ghPanel, /GitHub SDK turn · PR #2 @ 6bae87536327/);
  assert.match(ghPanel, />Classify</);
  assert.match(ghPanel, />Rehearse</);
});

test("the timeline is display-only: it never changes validation, the candidate hash or provenance", async t => {
  const { result, events, staged } = await liveRun();
  const record = agentActivity(result, events)!;
  const extracted = fromTrajectory(result);
  const temp = mkdtempSync(join(tmpdir(), "activity-"));
  t.after(() => rmSync(temp, { recursive: true }));
  const write = (name: string, value: unknown) => {
    const file = join(temp, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const plain = write("plain.json", extracted);
  const timed = write("timed.json", { ...extracted, agentActivity: record });
  const forged = write("forged.json", { ...extracted, agentActivity: { ...record, steps: [{ tool: "x" }] } });
  const smuggled = write("smuggled.json", {
    ...extracted,
    agentActivity: { ...record, sql: "DROP TABLE invoices;" },
    handoff: { channel: "github", sessionId: "ses_fake", artifactId: "art_fake", recordedAt: "2026-12-13T09:00:00.000Z" },
  });
  const base = handoff(false, plain);
  for (const file of [timed, forged, smuggled]) {
    const other = handoff(false, file);
    assert.equal(other.hash, base.hash);
    assert.equal(other.sql, base.sql);
    assert.deepEqual(validateProposal(JSON.parse(readFileSync(file, "utf8"))), validateProposal(staged));
  }
  assert.deepEqual(activityView(false), { mode: "replay", label: "Replay: no live agent trajectory", record: null });
  assert.equal(activityView(false, plain).mode, "imported");
  assert.equal(activityView(true, plain).mode, "imported");
  assert.equal(activityView(false, forged).mode, "imported");
  assert.deepEqual(activityView(false, timed), { mode: "recorded", label: "Recorded SDK turn · saved with this proposal file", record });
  assert.equal(activityView(true, timed).mode, "live");
  // Even when a file claims handoff.channel === "github", --proposal renders as recorded, never github or live.
  assert.equal(activityView(false, smuggled).mode, "recorded");
  assert.equal(JSON.stringify(activityView(false, smuggled).record).includes("DROP"), false);
  // Only an explicit githubLatest CLI invocation produces mode "github".
  const ghView = activityView(false, timed, {
    githubLatest: { pullNumber: 2, headSha: "6bae87536327373a133d9f024142032a7f3d4353" },
  });
  assert.equal(ghView.mode, "github");
  assert.equal(ghView.label, "GitHub SDK turn · PR #2 @ 6bae87536327");
});

test("activityFromEvents derives full timeline from events.ndjson including new tools, parallel calls, retries, and corrupt lines", () => {
  const t0 = Date.parse("2026-12-13T10:00:00.000Z");
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const lines = [
    JSON.stringify({ type: "turn.started", sessionId: "ses_gh_1", at: at(0), data: {} }),
    "not valid json {{{",
    JSON.stringify({
      type: "actions.requested", sessionId: "ses_gh_1", at: at(500),
      data: {
        calls: [
          { callId: "c1", toolName: "read_repo_file", args: { path: "app/db/schema.sql" } },
          { callId: "c2", toolName: "classify_migration", args: { sql: "ALTER TABLE invoices ADD COLUMN amount_cents integer;" } },
        ],
      },
    }),
    // Parallel result: c2 finishes before c1.
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(700),
      data: {
        callId: "c2", toolName: "classify_migration", isError: false,
        output: { migrationId: null, phase: "expand", deployable: false, statements: [{}, {}] },
      },
    }),
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(900),
      data: {
        callId: "c1", toolName: "read_repo_file", isError: false,
        output: { path: "app/db/schema.sql", totalLines: 14, content: "CREATE TABLE invoices..." },
      },
    }),
    // Nested subagent call must be ignored in top-level steps.
    JSON.stringify({
      type: "actions.requested", sessionId: "ses_gh_1", at: at(1000),
      data: { parentCallId: "sub_1", calls: [{ callId: "sub_c1", toolName: "read", args: { path: "ignored.txt" } }] },
    }),
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(1050),
      data: { callId: "sub_c1", toolName: "read", parentCallId: "sub_1", output: { totalLines: 2 }, isError: false },
    }),
    // Rehearsal with problems and probes.
    JSON.stringify({
      type: "actions.requested", sessionId: "ses_gh_1", at: at(1500),
      data: { calls: [{ callId: "c3", toolName: "rehearse_migration", args: {} }] },
    }),
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(2100),
      data: {
        callId: "c3", toolName: "rehearse_migration", isError: false,
        output: { ok: false, phase: "expand", problems: ["credit rejected", "int4 overflow"], probes: ["credit", "overflow"] },
      },
    }),
    // Rejected then retried propose_change with verdict.
    JSON.stringify({
      type: "actions.requested", sessionId: "ses_gh_1", at: at(2500),
      data: { calls: [{ callId: "c4", toolName: "propose_change", args: { sql: "ALTER TABLE invoices ADD COLUMN amount_cents integer;" } }] },
    }),
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(2600),
      data: { callId: "c4", toolName: "propose_change", isError: true, output: "Unsupported SQL" },
    }),
    JSON.stringify({
      type: "actions.requested", sessionId: "ses_gh_1", at: at(3000),
      data: { calls: [{ callId: "c5", toolName: "propose_change", args: {} }] },
    }),
    JSON.stringify({
      type: "action.result", sessionId: "ses_gh_1", at: at(3350),
      data: {
        callId: "c5", toolName: "propose_change", isError: false,
        output: JSON.stringify({
          sql: "ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
          findings: proposal.findings,
          plan: proposal.plan,
          signedCents: true,
          dualWrite: true,
          verdict: "needs-revision",
          artifactId: "art_gh_99",
        }),
      },
    }),
    JSON.stringify({
      type: "message.completed", sessionId: "ses_gh_1", at: at(3900),
      data: { text: "Prepared reviewed replacement proposal art_gh_99." },
    }),
    JSON.stringify({
      type: "turn.completed", sessionId: "ses_gh_1", at: at(4000),
      data: { usage: { inputTokens: 1500, outputTokens: 320 } },
    }),
    '{"truncated":',
  ];

  const a = activityFromEvents(parseTrace(lines.join("\n")));
  assert.equal(a.sessionId, "ses_gh_1");
  assert.equal(a.ok, true);
  assert.equal(a.startedAt, "2026-12-13T10:00:00.000Z");
  assert.equal(a.durationMs, 4000);
  assert.equal(a.replyChars, "Prepared reviewed replacement proposal art_gh_99.".length);
  assert.deepEqual(a.tokens, { input: 1500, output: 320 });
  assert.deepEqual(a.steps.map(s => [s.tool, s.kind, s.status]), [
    ["read_repo_file", "read", "ok"],
    ["classify_migration", "classify", "ok"],
    ["rehearse_migration", "rehearse", "ok"],
    ["propose_change", "propose", "error"],
    ["propose_change", "propose", "ok"],
  ]);
  assert.deepEqual(a.steps.map(s => [s.offsetMs, s.durationMs]), [
    [500, 400],
    [500, 200],
    [1500, 600],
    [2500, 100],
    [3000, 350],
  ]);
  assert.equal(a.steps[0].summary, "Read app/db/schema.sql · 14 lines");
  assert.deepEqual(a.steps[0].files, ["app/db/schema.sql"]);
  assert.equal(a.steps[1].summary, "Phase expand · not deployable · 2 statements");
  assert.equal(a.steps[2].summary, "Rehearsal failed · phase expand · 2 problems · 2 probes");
  assert.match(a.steps[3].summary, /Unsupported SQL/);
  assert.match(a.steps[4].summary, /needs-revision/);
  assert.equal(a.steps[4].artifactId, "art_gh_99");
  assert.ok(a.steps[4].decisions.includes("verdict: needs-revision"));
  assert.ok(a.steps[4].decisions.includes("SQL: ALTER TABLE invoices ADD COLUMN amount_cents bigint;"));
});

test("activityFromEvents handles missing timestamps and failed turns cleanly", () => {
  const events = [
    { type: "turn.started", sessionId: "ses_fail", data: {} },
    {
      type: "actions.requested", sessionId: "ses_fail",
      data: {
        calls: [
          { callId: "r1", toolName: "read_repo_file", args: { path: "app/missing.sql" } },
          { callId: "r2", toolName: "rehearse_migration", args: {} },
          { callId: "r3", toolName: "classify_migration", args: {} },
        ],
      },
    },
    { type: "action.result", sessionId: "ses_fail", data: { callId: "r1", toolName: "read_repo_file", isError: true, output: "ENOENT" } },
    { type: "action.result", sessionId: "ses_fail", data: { callId: "r2", toolName: "rehearse_migration", isError: true, output: "pg unreachable" } },
    { type: "action.result", sessionId: "ses_fail", data: { callId: "r3", toolName: "classify_migration", isError: true, output: "parse error" } },
    { type: "turn.failed", sessionId: "ses_fail", data: { message: "boom" } },
  ];
  const a = activityFromEvents(events);
  assert.equal(a.ok, false);
  assert.equal(a.startedAt, null);
  assert.equal(a.durationMs, null);
  assert.equal(a.tokens, null);
  assert.equal(a.steps.length, 3);
  assert.ok(a.steps.every(s => s.status === "error" && s.offsetMs === undefined && s.durationMs === undefined));
  assert.equal(a.steps[0].summary, "Could not read app/missing.sql");
  assert.equal(a.steps[1].summary, "pg unreachable");
  assert.equal(a.steps[2].summary, "parse error");
});
