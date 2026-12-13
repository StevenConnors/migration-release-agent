import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { HookContext } from "@grok/agent-sdk/hooks";
import type { SessionEvent } from "@grok/agent-sdk";
import activityHook from "../bot/hooks/activity.js";
import { activityRecord } from "../bot/lib/activity.js";
import { adapterDir, appRoot } from "../bot/lib/app-root.js";
import { appSource } from "../bot/lib/app-source.js";
import {
  digest, excerpt, incomingSql, migrationPath, repository, sources, validateProposal,
} from "../bot/lib/proposal.js";
import { activityView } from "../scripts/activity.js";
import { candidate as loadCandidate } from "../scripts/candidate.js";
import { resolveLatestGitHubHandoff } from "../scripts/handoff.js";

const { pullNumber, baseSha, headSha } = appSource;
type TurnCompletedEvent = Extract<SessionEvent, { type: "turn.completed" }>;
type TurnFailedEvent = Extract<SessionEvent, { type: "turn.failed" }>;

function makeProposal(overrides: Record<string, unknown> = {}) {
  const local = (file: string) => readFileSync(join(appRoot(), "..", file), "utf8");
  const evidence = [
    excerpt(migrationPath, incomingSql),
    ...sources.map((file) => excerpt(file, local(file))),
  ];
  const adapterContents = readFileSync(join(adapterDir("invoice-cents"), "amounts.mjs"), "utf8");
  const pin = { pullNumber, baseSha, headSha };
  const inspectionId = digest(JSON.stringify({ pin, evidence }));
  return {
    sql: "ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
    findings: [
      "app/db/schema.sql:4 exceeds the integer range at app/migrations/invoice-cents.sql:1 after conversion.",
      "app/migrations/invoice-cents.sql:2 blocks credits from app/services/legacy-queries.mjs:27 on backfill.",
      "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 share app/services/http.mjs:3.",
    ],
    plan: ["Expand; enable both writers.", "Backfill, verify parity, switch reads. Revert reads on divergence."],
    signedCents: true,
    dualWrite: true,
    source: "github",
    repository,
    pullNumber,
    baseSha,
    headSha,
    inspectionId,
    migrationPath,
    adapter: { path: "adapters/invoice-cents/amounts.mjs", sha256: digest(adapterContents), contents: adapterContents },
    evidence,
    incomingSql,
    ...overrides,
  };
}

function makeSessionEvents(sessionId: string, artifactId: string, proposal: Record<string, unknown>) {
  const t0 = Date.parse("2026-12-13T11:00:00.000Z");
  const at = (ms: number) => new Date(t0 + ms).toISOString();
  const pin = proposal.pullNumber
    ? { pullNumber: proposal.pullNumber, baseSha: proposal.baseSha, headSha: proposal.headSha }
    : null;
  const inspected = {
    inspectionId: proposal.inspectionId,
    pin,
    evidence: proposal.evidence,
    source: pin ? repository : "local playground scenario",
  };
  const proposed = {
    sql: proposal.sql,
    findings: proposal.findings,
    plan: proposal.plan,
    signedCents: proposal.signedCents,
    dualWrite: proposal.dualWrite,
    source: proposal.source,
    repository: proposal.repository,
    pullNumber: proposal.pullNumber,
    baseSha: proposal.baseSha,
    headSha: proposal.headSha,
    inspectionId: proposal.inspectionId,
    migrationPath: proposal.migrationPath,
    adapter: {
      path: (proposal.adapter as { path: string }).path,
      sha256: (proposal.adapter as { sha256: string }).sha256,
    },
    artifactId,
    download: `/v1/artifacts/${artifactId}/content`,
    deployed: false,
  };
  const events = [
    { type: "turn.started", sessionId, at: at(0), data: {} },
    { type: "actions.requested", sessionId, at: at(400), data: { calls: [{ callId: "c1", toolName: "inspect_change", args: {} }] } },
    { type: "action.result", sessionId, at: at(900), data: { callId: "c1", toolName: "inspect_change", output: inspected, isError: false } },
    { type: "actions.requested", sessionId, at: at(1500), data: { calls: [{ callId: "c2", toolName: "propose_change", args: {} }] } },
    { type: "action.result", sessionId, at: at(1850), data: { callId: "c2", toolName: "propose_change", output: JSON.stringify(proposed), isError: false } },
    { type: "message.completed", sessionId, at: at(2400), data: { text: `Staged ${artifactId}.` } },
    { type: "turn.completed", sessionId, at: at(2500), data: { usage: { inputTokens: 900, outputTokens: 180 } } },
  ];
  return events;
}

function makeHookContext(stateRoot: string, sessionId: string, channelId = "github"): HookContext {
  return {
    agent: { name: "migration-release-agent" },
    channel: { id: channelId, continuationToken: null },
    channelState: null,
    stateRoot,
    session: {
      id: sessionId,
      channelId,
      mode: "chat",
      auth: null,
      continuationKey: channelId === "github" ? `cont:github-pr:${repository}#${pullNumber}` : null,
    },
    host: {} as HookContext["host"],
    artifacts: {} as HookContext["artifacts"],
  };
}

test("activity hook persists activity/<sessionId>.json and GitHub handoff bundles with mode 0o600", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hook-state-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const proposal = makeProposal();
  const events = makeSessionEvents("ses_1", "art_1", proposal);

  mkdirSync(join(root, "sessions", "ses_1"), { recursive: true });
  writeFileSync(join(root, "sessions", "ses_1", "events.ndjson"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  mkdirSync(join(root, "artifacts", "content"), { recursive: true });
  writeFileSync(join(root, "artifacts", "content", "art_1"), JSON.stringify(proposal, null, 2));

  const ctx = makeHookContext(root, "ses_1", "github");
  const doneEvent = events.at(-1)! as unknown as TurnCompletedEvent;
  await activityHook.events["turn.completed"]!(doneEvent, ctx);

  const activityPath = join(root, "activity", "ses_1.json");
  const latestGithubPath = join(root, "handoffs", "latest-github.json");
  const latestPrPath = join(root, "handoffs", `latest-pr-${pullNumber}.json`);
  assert.ok(existsSync(activityPath));
  assert.ok(existsSync(latestGithubPath));
  assert.ok(existsSync(latestPrPath));
  assert.equal(statSync(activityPath).mode & 0o777, 0o600);
  assert.equal(statSync(latestGithubPath).mode & 0o777, 0o600);
  assert.equal(statSync(latestPrPath).mode & 0o777, 0o600);

  const savedActivity = activityRecord.parse(JSON.parse(readFileSync(activityPath, "utf8")));
  assert.equal(savedActivity.sessionId, "ses_1");
  assert.equal(savedActivity.ok, true);
  assert.equal(savedActivity.durationMs, 2500);
  assert.deepEqual(savedActivity.steps.map((s) => s.tool), ["inspect_change", "propose_change"]);
  assert.equal(savedActivity.steps[1].artifactId, "art_1");

  const bundle = JSON.parse(readFileSync(latestPrPath, "utf8"));
  assert.deepEqual(validateProposal(bundle), validateProposal(proposal));
  assert.deepEqual(activityRecord.parse(bundle.agentActivity), savedActivity);
  assert.equal(bundle.handoff.channel, "github");
  assert.equal(bundle.handoff.sessionId, "ses_1");
  assert.equal(bundle.handoff.artifactId, "art_1");
  assert.equal(typeof bundle.handoff.recordedAt, "string");
  assert.deepEqual(JSON.parse(readFileSync(latestGithubPath, "utf8")), bundle);

  // A subsequent playground turn writes its own handoff but does not overwrite latest-github.json.
  const playgroundProposal = makeProposal({ source: "playground", pullNumber: null, baseSha: null, headSha: null });
  const pgEvents = makeSessionEvents("ses_pg", "art_pg", playgroundProposal);
  mkdirSync(join(root, "sessions", "ses_pg"), { recursive: true });
  writeFileSync(join(root, "sessions", "ses_pg", "events.ndjson"), pgEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  await activityHook.events["turn.completed"]!(pgEvents.at(-1)! as unknown as TurnCompletedEvent, makeHookContext(root, "ses_pg", "http"));
  assert.ok(existsSync(join(root, "activity", "ses_pg.json")));
  assert.ok(existsSync(join(root, "handoffs", "http-ses_pg.json")));
  assert.equal(JSON.parse(readFileSync(latestGithubPath, "utf8")).handoff.sessionId, "ses_1");
});

test("activity hook synthesizes handoff when artifact content is missing and handles failed turns safely", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hook-synth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // Nested under agent name, no artifacts/content file on disk.
  const proposal = makeProposal();
  const events = makeSessionEvents("ses_nested", "art_missing", proposal);
  mkdirSync(join(root, "migration-release-agent", "sessions", "ses_nested"), { recursive: true });
  writeFileSync(
    join(root, "migration-release-agent", "sessions", "ses_nested", "events.ndjson"),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  await activityHook.events["turn.completed"]!(
    events.at(-1)! as unknown as TurnCompletedEvent,
    makeHookContext(root, "ses_nested", "github"),
  );
  const synthesized = JSON.parse(readFileSync(join(root, "handoffs", `latest-pr-${pullNumber}.json`), "utf8"));
  assert.deepEqual(validateProposal(synthesized), validateProposal(proposal));
  assert.ok(Array.isArray(synthesized.evidence) && synthesized.evidence.length === sources.length + 1);
  assert.equal(synthesized.handoff.sessionId, "ses_nested");

  // Failed turn with no successful propose_change records activity with ok=false and keeps latest-github intact.
  const failEvents = [
    { type: "turn.started", sessionId: "ses_fail", at: "2026-12-13T11:05:00.000Z", data: {} },
    { type: "turn.failed", sessionId: "ses_fail", at: "2026-12-13T11:05:02.000Z", data: { message: "rate limited" } },
  ];
  mkdirSync(join(root, "sessions", "ses_fail"), { recursive: true });
  writeFileSync(join(root, "sessions", "ses_fail", "events.ndjson"), failEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
  await activityHook.events["turn.failed"]!(
    failEvents[1] as unknown as TurnFailedEvent,
    makeHookContext(root, "ses_fail", "github"),
  );
  const failedActivity = activityRecord.parse(JSON.parse(readFileSync(join(root, "activity", "ses_fail.json"), "utf8")));
  assert.equal(failedActivity.ok, false);
  assert.equal(failedActivity.durationMs, 2000);
  assert.equal(JSON.parse(readFileSync(join(root, "handoffs", "latest-github.json"), "utf8")).handoff.sessionId, "ses_nested");

  // Hook I/O errors are swallowed and never disrupt the session.
  await assert.doesNotReject(async () => {
    await activityHook.events["turn.completed"]!(
      events.at(-1)! as unknown as TurnCompletedEvent,
      makeHookContext(join(root, "sessions", "ses_fail", "events.ndjson"), "ses_bad", "github"),
    );
  });
});

test("resolveLatestGitHubHandoff prefers latest-pr-<N>.json and falls back to artifacts + sessions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff-resolve-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const proposal = makeProposal();
  const events = makeSessionEvents("ses_1", "art_1", proposal);

  // 1. Empty stateRoot errors helpfully with serve --cursor-events instructions.
  assert.throws(
    () => resolveLatestGitHubHandoff({ stateRoot: root }),
    /No GitHub SDK review found[\s\S]*agent-sdk serve --dir \. --cursor-events --repo StevenConnors\/demo-db-migration/,
  );

  // 2. Fallback to artifacts/ + sessions/<id>/events.ndjson when handoffs/ is absent.
  mkdirSync(join(root, "artifacts", "content"), { recursive: true });
  mkdirSync(join(root, "sessions", "ses_1"), { recursive: true });
  writeFileSync(join(root, "sessions", "ses_1", "events.ndjson"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(root, "artifacts", "content", "art_1"), JSON.stringify(proposal, null, 2));
  writeFileSync(join(root, "artifacts", "art_1.json"), JSON.stringify({
    id: "art_1",
    kind: "migration-proposal",
    sessionId: "ses_1",
    source: "model",
    data: {},
    createdAt: "2026-12-13T11:00:01.000Z",
    updatedAt: "2026-12-13T11:00:02.000Z",
  }));

  const fromArtifact = resolveLatestGitHubHandoff({ stateRoot: root });
  assert.equal(fromArtifact.source, "artifact");
  assert.equal(fromArtifact.file, join(root, "artifacts", "content", "art_1"));
  assert.equal(fromArtifact.artifactId, "art_1");
  assert.equal(fromArtifact.sessionId, "ses_1");
  assert.ok(fromArtifact.activity);
  assert.equal(fromArtifact.activity!.steps.length, 2);

  // Provenance view uses the recovered activity for --github --latest.
  const ghView = activityView(false, fromArtifact.file, {
    githubLatest: { pullNumber, headSha, record: fromArtifact.activity },
  });
  assert.equal(ghView.mode, "github");
  assert.equal(ghView.label, `GitHub SDK turn · PR #${pullNumber} @ ${headSha.slice(0, 12)}`);
  assert.equal(ghView.record?.sessionId, "ses_1");

  // 3. When handoffs/latest-pr-2.json exists, it takes precedence over artifacts/ and latest-github.json.
  await activityHook.events["turn.completed"]!(
    events.at(-1)! as unknown as TurnCompletedEvent,
    makeHookContext(root, "ses_1", "github"),
  );
  // Write a different PR into latest-github.json to prove latest-pr-2.json is preferred.
  writeFileSync(
    join(root, "handoffs", "latest-github.json"),
    JSON.stringify({ ...proposal, pullNumber: 99, headSha: "f".repeat(40) }),
  );
  const fromHandoff = resolveLatestGitHubHandoff({ stateRoot: root });
  assert.equal(fromHandoff.source, "handoff");
  assert.equal(fromHandoff.file, join(root, "handoffs", `latest-pr-${pullNumber}.json`));
  assert.equal(fromHandoff.activity?.sessionId, "ses_1");
});

test("resolveLatestGitHubHandoff rejects stale or mismatched revisions cleanly", (t) => {
  const root = mkdtempSync(join(tmpdir(), "handoff-stale-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, "handoffs"), { recursive: true });
  const staleHead = makeProposal({ headSha: "a".repeat(40) });
  writeFileSync(join(root, "handoffs", `latest-pr-${pullNumber}.json`), JSON.stringify(staleHead));

  assert.throws(
    () => resolveLatestGitHubHandoff({ stateRoot: root }),
    /stale or mismatched review[\s\S]*aaaaaaaaaaaa[\s\S]*agent-sdk serve --dir \. --cursor-events/,
  );

  // Playground-only handoff is ignored and treated as no GitHub review.
  rmSync(join(root, "handoffs", `latest-pr-${pullNumber}.json`));
  const playground = makeProposal({ source: "playground", pullNumber: null, baseSha: null, headSha: null });
  writeFileSync(join(root, "handoffs", "latest-github.json"), JSON.stringify(playground));
  assert.throws(
    () => resolveLatestGitHubHandoff({ stateRoot: root }),
    /No GitHub SDK review found/,
  );
});

test("tampered agentActivity or handoff metadata never alters candidate hash, SQL, or provenance", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "handoff-tamper-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  // Build a playground-pinned proposal so candidate(false, ...) runs offline without git fetch.
  const local = (file: string) => readFileSync(join(appRoot(), "..", file), "utf8");
  const evidence = [
    excerpt(migrationPath, incomingSql),
    ...sources.map((file) => excerpt(file, local(file))),
  ];
  const baseProposal = makeProposal({
    source: "playground",
    pullNumber: null,
    baseSha: null,
    headSha: null,
    inspectionId: digest(JSON.stringify({ pin: null, evidence })),
  });
  const plainFile = join(temp, "plain.json");
  const tamperedFile = join(temp, "tampered.json");
  writeFileSync(plainFile, JSON.stringify(baseProposal));
  writeFileSync(tamperedFile, JSON.stringify({
    ...baseProposal,
    agentActivity: { version: 1, model: "fake", sessionId: "s", ok: true, startedAt: null, durationMs: null, replyChars: 0, tokens: null, steps: [], sql: "DROP TABLE invoices;" },
    handoff: { channel: "github", mode: "live", sql: "DROP TABLE invoices;", sessionId: "s", artifactId: "a", recordedAt: "2026-12-13T00:00:00.000Z" },
  }));

  const clean = loadCandidate(false, plainFile);
  const tampered = loadCandidate(false, tamperedFile);
  assert.equal(tampered.hash, clean.hash);
  assert.equal(tampered.sql, clean.sql);
  assert.deepEqual(validateProposal(JSON.parse(readFileSync(tamperedFile, "utf8"))), validateProposal(baseProposal));
  // Imported file never renders as "live" or "github" without CLI flags.
  const view = activityView(false, tamperedFile);
  assert.equal(view.mode, "recorded");
  assert.notEqual(view.mode, "live");
  assert.notEqual(view.mode, "github");
});

test("activity hook writes handoff bundle for generalized proposal artifact with extra metadata keys", async () => {
  const temp = mkdtempSync(join(tmpdir(), "handoff-generalized-"));
  const stateRoot = join(temp, "state");
  const sessionId = "ses_gen_pr2";
  const artifactId = "art_gen_pr2";

  const local = (file: string) => readFileSync(join(appRoot(), "..", file), "utf8");
  const initialEvidence = [
    excerpt(migrationPath, incomingSql),
    excerpt("app/db/schema.sql", local("app/db/schema.sql")),
  ];
  const fullEvidence = [
    ...initialEvidence,
    ...sources.filter((f) => f !== "app/db/schema.sql").map((file) => excerpt(file, local(file))),
  ];
  const pin = { pullNumber: appSource.pullNumber, baseSha: appSource.baseSha, headSha: appSource.headSha };
  const inspectionId = digest(JSON.stringify({ pin, evidence: initialEvidence }));

  const generalizedProposal = {
    ...makeProposal({
      inspectionId,
      findings: [
        "app/db/schema.sql:4 exceeds the integer range at app/migrations/invoice-cents.sql:1 after conversion; app/test/invoices.test.mjs:75 verifies 25000000.00.",
        "app/migrations/invoice-cents.sql:2 blocks credits from app/services/legacy-queries.mjs:27 on backfill.",
        "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 share app/services/http.mjs:3.",
      ],
    }),
    verdict: "changes_requested",
    migrationPath,
    migrationPaths: [migrationPath],
    incomingSql,
    classification: {
      sha256: digest(incomingSql),
      phase: "expand",
      deployable: true,
      concurrent: false,
      statements: [],
      rollbackSql: ["ALTER TABLE invoices DROP COLUMN IF EXISTS amount_cents;"],
    },
    evidence: fullEvidence,
  };

  mkdirSync(join(stateRoot, "sessions", sessionId), { recursive: true });
  mkdirSync(join(stateRoot, "artifacts", "content"), { recursive: true });
  writeFileSync(
    join(stateRoot, "artifacts", "content", artifactId),
    JSON.stringify(generalizedProposal, null, 2),
  );
  writeFileSync(
    join(stateRoot, "sessions", sessionId, "events.ndjson"),
    [
      JSON.stringify({ type: "session.created", at: "2026-12-13T11:40:00.000Z", data: { model: "grok-4.7" } }),
      JSON.stringify({
        type: "actions.requested",
        at: "2026-12-13T11:40:01.000Z",
        data: { calls: [{ callId: "c1", toolName: "propose_change", input: { verdict: "changes_requested" } }] },
      }),
      JSON.stringify({
        type: "action.result",
        at: "2026-12-13T11:40:02.000Z",
        data: {
          callId: "c1",
          toolName: "propose_change",
          isError: false,
          output: JSON.stringify({ ...generalizedProposal, artifactId }),
        },
      }),
    ].join("\n") + "\n",
  );

  await activityHook.events["turn.completed"]!(
    { type: "turn.completed", at: "2026-12-13T11:40:03.000Z", data: {} } as never,
    {
      stateRoot,
      session: {
        id: sessionId,
        channelId: "github",
        continuationKey: `cont:github-pr:${appSource.repository}#${appSource.pullNumber}`,
      },
      channel: { id: "github" },
    } as never,
  );

  const latestPr = join(stateRoot, "handoffs", `latest-pr-${appSource.pullNumber}.json`);
  const latestGithub = join(stateRoot, "handoffs", "latest-github.json");
  assert.equal(existsSync(latestPr), true);
  assert.equal(existsSync(latestGithub), true);

  const resolved = resolveLatestGitHubHandoff({ stateRoot });
  assert.equal(resolved.file, latestPr);
  assert.ok(resolved.activity);
  assert.equal(resolved.activity.steps.length, 1);

  // Verify candidate(true, ...) accepts the generalized 2-file GitHub inspectionId.
  const loaded = loadCandidate(true, resolved.file);
  assert.equal(loaded.imported, true);
  assert.equal(loaded.sql, "ALTER TABLE invoices ADD COLUMN amount_cents bigint;");
});
