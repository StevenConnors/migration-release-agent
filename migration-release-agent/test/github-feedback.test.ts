import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { HookContext } from "@grok/agent-sdk/hooks";
import { createMemoryKv } from "@grok/agent-sdk/kv";
import type { ToolContext } from "@grok/agent-sdk/tools";
import githubFeedbackHook from "../bot/hooks/github-feedback.js";
import { appCheckout } from "../bot/lib/app-root.js";
import {
  formatReviewComment,
  formatSuggestionBody,
  publishGitHubFeedback,
  reviewMarker,
  suggestionMarker,
  type FeedbackGitHubClient,
  type ReviewFeedbackInput,
} from "../bot/lib/github-feedback.js";
import { incomingSql, migrationPath, repository, reviewKey, sources } from "../bot/lib/proposal.js";
import inspect from "../bot/tools/inspect_change.js";
import propose from "../bot/tools/propose_change.js";
import readRepoFile from "../bot/tools/read_repo_file.js";

const BASE_SHA = "e90c884852bb6e0ecc396942bb64b1d9172ae159";
const HEAD_SHA = "6bae87536327373a133d9f024142032a7f3d4353";
const SAFE_SQL = "ALTER TABLE invoices ADD COLUMN amount_cents bigint;";

function sampleReview(overrides: Partial<ReviewFeedbackInput> = {}): ReviewFeedbackInput {
  return {
    repository,
    pullNumber: 2,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    migrationPath,
    incomingSql,
    sql: SAFE_SQL,
    findings: [
      "app/db/schema.sql:4 exceeds the integer range at app/migrations/invoice-cents.sql:1 after conversion.",
      "app/migrations/invoice-cents.sql:2 blocks credits from app/services/legacy-queries.mjs:33 on backfill.",
      "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 share app/services/http.mjs:3.",
    ],
    plan: [
      "Expand with nullable bigint column and dual-write both representations.",
      "Backfill in batches, verify parity against app/services/legacy-queries.mjs:33, then switch reads.",
    ],
    artifactId: "art_001",
    sessionId: "sess_001",
    model: "grok-4.7",
    ...overrides,
  };
}

type StubState = {
  comments: Array<{ id: number; body: string }>;
  reviewComments: Array<{
    id: number;
    path: string;
    body: string;
    commit_id: string;
    original_commit_id?: string;
  }>;
  calls: {
    listComments: Array<Record<string, unknown>>;
    createComment: Array<Record<string, unknown>>;
    updateComment: Array<Record<string, unknown>>;
    listReviewComments: Array<Record<string, unknown>>;
    createReview: Array<Record<string, unknown>>;
    unexpected: string[];
  };
  failCreateComment?: Error;
  failCreateReview?: Error;
};

function createStubGitHub(init: Partial<Pick<StubState, "comments" | "reviewComments" | "failCreateComment" | "failCreateReview">> = {}) {
  const state: StubState = {
    comments: [...(init.comments ?? [])],
    reviewComments: [...(init.reviewComments ?? [])],
    calls: {
      listComments: [],
      createComment: [],
      updateComment: [],
      listReviewComments: [],
      createReview: [],
      unexpected: [],
    },
    failCreateComment: init.failCreateComment,
    failCreateReview: init.failCreateReview,
  };
  let nextCommentId = 1000;
  let nextReviewId = 5000;

  const gh: FeedbackGitHubClient = {
    rest: {
      issues: {
        async listComments(params) {
          state.calls.listComments.push(params);
          const perPage = params.per_page ?? 100;
          const page = params.page ?? 1;
          const start = (page - 1) * perPage;
          return { data: state.comments.slice(start, start + perPage) };
        },
        async createComment(params) {
          state.calls.createComment.push(params);
          if (state.failCreateComment) throw state.failCreateComment;
          const id = nextCommentId++;
          state.comments.push({ id, body: params.body });
          return { data: { id } };
        },
        async updateComment(params) {
          state.calls.updateComment.push(params);
          const existing = state.comments.find((c) => c.id === params.comment_id);
          if (existing) existing.body = params.body;
          return { data: { id: params.comment_id } };
        },
      },
      pulls: {
        async listReviewComments(params) {
          state.calls.listReviewComments.push(params);
          const perPage = params.per_page ?? 100;
          const page = params.page ?? 1;
          const start = (page - 1) * perPage;
          return { data: state.reviewComments.slice(start, start + perPage) };
        },
        async createReview(params) {
          state.calls.createReview.push(params);
          if (state.failCreateReview) throw state.failCreateReview;
          const id = nextReviewId++;
          for (const comment of params.comments ?? []) {
            state.reviewComments.push({
              id: nextReviewId++,
              path: comment.path,
              body: comment.body,
              commit_id: params.commit_id ?? "",
            });
          }
          return { data: { id } };
        },
      },
    },
  };

  return { gh, state };
}

function withEnv(key: string, value: string | undefined, fn: () => Promise<void> | void) {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  const restore = () => {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  };
  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).then === "function") {
      return (result as Promise<void>).finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function createHookContext(options: {
  channelId?: string;
  sessionId?: string;
  continuationKey?: string | null;
  purpose?: "live" | "eval";
  dryRun?: boolean;
  kv?: ReturnType<typeof createMemoryKv>;
  gh?: FeedbackGitHubClient;
  artifacts?: Array<{ id: string; kind: string; data: unknown }>;
} = {}) {
  const kv = options.kv ?? createMemoryKv();
  const { gh, state } = options.gh ? { gh: options.gh, state: undefined } : createStubGitHub();
  let octokitCalls = 0;
  const ctx = {
    agent: { name: "migration-release-agent" },
    channel: {
      id: options.channelId ?? "github",
      continuationToken: options.continuationKey ?? null,
    },
    channelState: null,
    stateRoot: "/tmp/unused",
    session: {
      id: options.sessionId ?? "sess_001",
      channelId: options.channelId ?? "github",
      mode: "interactive",
      purpose: options.purpose ?? "live",
      dryRun: options.dryRun ?? false,
      auth: null,
      continuationKey: options.continuationKey === undefined
        ? `cont:github-pr:${repository}#2`
        : options.continuationKey,
    },
    host: {
      kv,
      github: {
        async getOctokit() {
          octokitCalls += 1;
          return gh;
        },
      },
    },
    artifacts: {
      async list() {
        return options.artifacts ?? [];
      },
      async tag() {
        throw new Error("Hook must not tag artifacts");
      },
      async page() {
        return { records: options.artifacts ?? [] };
      },
    },
  } as unknown as HookContext;
  return { ctx, kv, state, getOctokitCalls: () => octokitCalls };
}

test("formatReviewComment renders marker, verdict, permalinks, checks, SQL diff, plan and footer", () => {
  const body = formatReviewComment(sampleReview({
    classification: {
      phase: "expand",
      deployable: true,
      statements: [
        {
          index: 0,
          category: "expand",
          reason: "Adds invoices.amount_cents nullable bigint column.",
        },
      ],
    },
    rehearsal: {
      ok: true,
      detail: "Applied cleanly against shadow Postgres 16.",
      probeResults: [
        { name: "legacy-select", ok: true, detail: "2 rows returned" },
        { name: "legacy-insert", ok: true },
      ],
    },
  }));

  assert.ok(body.startsWith(`${reviewMarker(2)}\n`));
  assert.match(body, /## Migration Engineer Review — Changes Requested/);
  assert.match(body, new RegExp(`\`${BASE_SHA.slice(0, 8)}\\.\\.${HEAD_SHA.slice(0, 8)}\``));
  assert.match(body, new RegExp(`\\[\`${migrationPath}\`\\]\\(https://github\\.com/${repository}/blob/${HEAD_SHA}/${migrationPath}\\)`));

  // Base-branch citations point to baseSha; migrationPath citations point to headSha.
  assert.ok(body.includes(`[\`app/db/schema.sql:4\`](https://github.com/${repository}/blob/${BASE_SHA}/app/db/schema.sql#L4)`));
  assert.ok(body.includes(`[\`app/migrations/invoice-cents.sql:1\`](https://github.com/${repository}/blob/${HEAD_SHA}/app/migrations/invoice-cents.sql#L1)`));
  assert.ok(body.includes(`[\`app/migrations/invoice-cents.sql:2\`](https://github.com/${repository}/blob/${HEAD_SHA}/app/migrations/invoice-cents.sql#L2)`));
  assert.ok(body.includes(`[\`app/services/legacy-queries.mjs:33\`](https://github.com/${repository}/blob/${BASE_SHA}/app/services/legacy-queries.mjs#L33)`));

  // Deterministic checks + breakdown.
  assert.match(body, /Static AST \(`libpg-query`\)/);
  assert.match(body, /Pass \(`expand`\)/);
  assert.match(body, /Shadow PostgreSQL Rehearsal/);
  assert.match(body, /\*\*PASS\*\* `legacy-select`/);

  // Suggested SQL and compact diff.
  assert.match(body, /### Suggested Safer SQL/);
  assert.ok(body.includes(`\`\`\`sql\n${SAFE_SQL}\n\`\`\``));
  assert.match(body, /```diff\n- ALTER TABLE invoices ADD COLUMN amount_cents integer;/);
  assert.match(body, /\+ ALTER TABLE invoices ADD COLUMN amount_cents bigint;/);

  // Collapsible rollout plan.
  assert.ok(body.includes("<details>\n<summary>Rollout & verification plan (2 steps)</summary>"));

  // Metadata and boundary footer.
  assert.match(body, /Artifact: `art_001` · Session: `sess_001` · Model: `grok-4\.7`/);
  assert.match(body, /Review-only advisory — this agent cannot approve, merge, or deploy\./);
});

test("formatReviewComment supports all three verdicts and backward-compatible main proposal shape", () => {
  const approved = formatReviewComment(sampleReview({
    verdict: "approve",
    sql: incomingSql,
    classification: undefined,
    rehearsal: undefined,
  }));
  assert.match(approved, /## Migration Engineer Review — Safe Expand/);
  assert.match(approved, /Not run in this turn/);
  assert.doesNotMatch(approved, /### Suggested Safer SQL/);

  const refused = formatReviewComment(sampleReview({
    verdict: "refuse",
    sql: null,
    classification: {
      phase: "contract",
      deployable: false,
      statements: [
        {
          category: "contract",
          reason: "Drops invoices.amount_dollars while legacy services read it.",
          remedy: "Ship the drop as a contract migration after readers switch.",
        },
      ],
    },
    rehearsal: {
      ok: false,
      problems: ["legacy-select failed: column amount_dollars does not exist"],
    },
  }));
  assert.match(refused, /## Migration Engineer Review — Refused/);
  assert.match(refused, /Blocked \(`contract`\)/);
  assert.match(refused, /_Remedy:_ Ship the drop as a contract migration/);
  assert.match(refused, /Rehearsal problems:/);
  assert.doesNotMatch(refused, /### Suggested Safer SQL/);

  // Current main proposal summary shape (no verdict, no incomingSql, no artifactId, no classification/rehearsal).
  const legacyMainShape = formatReviewComment({
    repository,
    pullNumber: 2,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    migrationPath,
    sql: SAFE_SQL,
    findings: ["app/db/schema.sql:4 uses numeric(12,2)."],
    plan: ["Expand first.", "Verify parity."],
  });
  assert.match(legacyMainShape, /## Migration Engineer Review — Changes Requested/);
  assert.match(legacyMainShape, /### Suggested Safer SQL/);
  assert.doesNotMatch(legacyMainShape, /```diff/);

  // Inferred approve when verdict omitted and sql equals incomingSql.
  const inferredApprove = formatReviewComment({
    repository,
    pullNumber: 2,
    baseSha: BASE_SHA,
    headSha: HEAD_SHA,
    migrationPaths: [migrationPath],
    incomingSql: SAFE_SQL,
    sql: SAFE_SQL,
    findings: ["app/migrations/invoice-cents.sql:1 is a safe nullable expand."],
    plan: ["Apply expand migration."],
  });
  assert.match(inferredApprove, /## Migration Engineer Review — Safe Expand/);
  assert.doesNotMatch(inferredApprove, /### Suggested Safer SQL/);
});

test("formatReviewComment and formatSuggestionBody sanitize HTML, control chars, and fence breakouts", () => {
  const hostileReview = sampleReview({
    incomingSql: "-- ```\n-- <script>alert(1)</script>\nALTER TABLE invoices ADD CONSTRAINT c CHECK (amount_cents >= 0) NOT VALID;\n",
    sql: "-- ```\n-- <img src=x onerror=alert(1)>\nALTER TABLE invoices ADD COLUMN amount_cents bigint;\n",
    findings: [
      "app/migrations/invoice-cents.sql:1 contains <script>alert(1)</script> and <img src=x onerror=alert(2)> and ```breakout``` \x00\x07\u202e",
    ],
    plan: [
      "Step with <!-- fake-marker --> and ```sql\nDROP TABLE users;\n``` injection.",
    ],
    artifactId: "art_<script>bad</script>",
  });

  const body = formatReviewComment(hostileReview);
  assert.ok(body.startsWith(`${reviewMarker(2)}\n`));

  // No raw hostile HTML tags or spoofed comments anywhere in the rendered body.
  assert.doesNotMatch(body, /<script/i);
  assert.doesNotMatch(body, /<\/script/i);
  assert.doesNotMatch(body, /<img\b/i);
  assert.doesNotMatch(body, /<!-- fake-marker -->/);
  assert.doesNotMatch(body, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202e]/);

  // Legitimate SQL comparison operator preserved intact.
  assert.ok(body.includes("amount_cents >= 0"));

  // Triple backticks inside untrusted SQL or findings cannot close fences.
  const withoutMarker = body.slice(body.indexOf("\n") + 1);
  assert.doesNotMatch(withoutMarker, /<!--/);
  const sqlFenceMatches = body.match(/^```/gm) ?? [];
  assert.equal(sqlFenceMatches.length % 2, 0, "all fenced code blocks must remain balanced");

  // formatSuggestionBody uses an outer fence longer than any inner backtick run and neutralizes HTML tags.
  const suggestion = formatSuggestionBody("-- ```\n<script>alert(1)</script>\nSELECT 1;", { headSha: HEAD_SHA });
  assert.ok(suggestion.includes(suggestionMarker(HEAD_SHA)));
  assert.ok(suggestion.includes("````suggestion\n"));
  assert.ok(suggestion.endsWith("\n````"));
  assert.doesNotMatch(suggestion, /<script/i);
});

test("publishGitHubFeedback creates on first run, updates in place on second run, and posts COMMENT-only inline suggestion", async () => {
  const { gh, state } = createStubGitHub();

  const first = await publishGitHubFeedback(gh, sampleReview());
  assert.equal(first.action, "created");
  assert.equal(first.verdict, "changes_requested");
  assert.equal(first.inlineSuggestion, "created");
  assert.equal(state.calls.listComments.length, 1);
  assert.equal(state.calls.createComment.length, 1);
  assert.equal(state.calls.updateComment.length, 0);
  assert.equal(state.calls.createReview.length, 1);

  // Verify review uses event: "COMMENT" strictly (never APPROVE or REQUEST_CHANGES).
  const reviewCall = state.calls.createReview[0] as {
    event: string;
    commit_id: string;
    comments: Array<{ path: string; start_line?: number; line: number; body: string }>;
  };
  assert.equal(reviewCall.event, "COMMENT");
  assert.equal(reviewCall.commit_id, HEAD_SHA);
  assert.equal(reviewCall.comments.length, 1);
  assert.equal(reviewCall.comments[0].path, migrationPath);
  assert.equal(reviewCall.comments[0].start_line, 1);
  assert.equal(reviewCall.comments[0].line, 2);
  assert.ok(reviewCall.comments[0].body.includes("```suggestion\n"));
  assert.ok(reviewCall.comments[0].body.includes(SAFE_SQL));

  // Second run updates the existing PR comment in place and skips duplicate inline suggestion for the same headSha.
  const second = await publishGitHubFeedback(gh, sampleReview({ artifactId: "art_002" }));
  assert.equal(second.action, "updated");
  assert.equal(second.commentId, first.commentId);
  assert.equal(second.inlineSuggestion, "skipped");
  assert.equal(state.calls.createComment.length, 1);
  assert.equal(state.calls.updateComment.length, 1);
  assert.equal(state.calls.createReview.length, 1);
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /Artifact: `art_002`/);
});

test("publishGitHubFeedback paginates comments, handles 1-line suggestions, and soft-fails inline review 422/403", async () => {
  const existingComments = Array.from({ length: 105 }, (_, i) => ({
    id: i + 1,
    body: i === 103 ? `${reviewMarker(2)}\nold body` : `unrelated comment ${i}`,
  }));
  const { gh, state } = createStubGitHub({
    comments: existingComments,
    failCreateReview: Object.assign(new Error("Unprocessable Entity"), { status: 422 }),
  });

  const result = await publishGitHubFeedback(
    gh,
    sampleReview({ incomingSql: "ALTER TABLE invoices ADD COLUMN amount_cents integer;\n" }),
  );
  assert.equal(result.action, "updated");
  assert.equal(result.commentId, 104);
  assert.equal(state.calls.listComments.length, 2);
  assert.equal(result.inlineSuggestion, "failed");
  assert.match(result.inlineSuggestionError ?? "", /Unprocessable Entity/);

  // 1-line incoming SQL must omit start_line to avoid GitHub 422 errors.
  const reviewCall = state.calls.createReview[0] as {
    comments: Array<{ start_line?: number; line: number }>;
  };
  assert.equal(reviewCall.comments[0].start_line, undefined);
  assert.equal(reviewCall.comments[0].line, 1);

  // inlineSuggestion: false skips pulls.createReview completely.
  const { gh: gh2, state: state2 } = createStubGitHub();
  const noInline = await publishGitHubFeedback(gh2, sampleReview(), { inlineSuggestion: false });
  assert.equal(noInline.action, "created");
  assert.equal(noInline.inlineSuggestion, "not_applicable");
  assert.equal(state2.calls.createReview.length, 0);
});

function turnCompletedEvent(sessionId = "sess_001") {
  return {
    type: "turn.completed" as const,
    index: 1,
    sessionId,
    at: "2026-12-13T11:15:00.000Z",
    data: {},
  };
}

test("hook does nothing when GITHUB_POST_REVIEW is unset or '0'", async () => {
  const turnCompleted = githubFeedbackHook.events["turn.completed"]!;
  const event = turnCompletedEvent();

  for (const envVal of [undefined, "0", "false", ""]) {
    await withEnv("GITHUB_POST_REVIEW", envVal, async () => {
      const { ctx, kv, getOctokitCalls } = createHookContext();
      await kv.put(`proposal:${ctx.session.id}`, sampleReview());
      await turnCompleted(event, ctx);
      assert.equal(getOctokitCalls(), 0);
    });
  }
});

test("hook does nothing on non-GitHub channel, eval, or dryRun even when GITHUB_POST_REVIEW=1", async () => {
  const turnCompleted = githubFeedbackHook.events["turn.completed"]!;
  const event = turnCompletedEvent();

  await withEnv("GITHUB_POST_REVIEW", "1", async () => {
    for (const opts of [
      { channelId: "http" },
      { channelId: "slack" },
      { channelId: "github", purpose: "eval" as const },
      { channelId: "github", dryRun: true },
    ]) {
      const { ctx, kv, getOctokitCalls } = createHookContext(opts);
      await kv.put(`proposal:${ctx.session.id}`, sampleReview());
      await turnCompleted(event, ctx);
      assert.equal(getOctokitCalls(), 0);
    }
  });
});

test("hook publishes on GitHub turn.completed, deduplicates in KV, falls back for artifactId/incomingSql, and soft-fails errors", async () => {
  const turnCompleted = githubFeedbackHook.events["turn.completed"]!;
  const event = turnCompletedEvent();

  await withEnv("GITHUB_POST_REVIEW", "1", async () => {
    const { ctx, kv, state } = createHookContext({
      artifacts: [{ id: "art_from_list", kind: "migration-proposal", data: {} }],
    });
    // Store bare summary (no artifactId, no incomingSql) plus inspection evidence to test fallback recovery.
    await kv.put(`inspection:${ctx.session.id}`, {
      inspectionId: "insp_1",
      pin: { pullNumber: 2, baseSha: BASE_SHA, headSha: HEAD_SHA },
      evidence: [
        {
          path: migrationPath,
          lines: [
            { line: 1, text: "ALTER TABLE invoices ADD COLUMN amount_cents integer;" },
            { line: 2, text: "ALTER TABLE invoices ADD CONSTRAINT invoices_amount_cents_nonneg CHECK (amount_cents >= 0) NOT VALID;" },
          ],
        },
      ],
    });
    const bareSummary = sampleReview({ artifactId: undefined, incomingSql: undefined });
    await kv.put(`proposal:${ctx.session.id}`, bareSummary);

    await turnCompleted(event, ctx);
    assert.equal(state!.calls.createComment.length, 1);
    assert.equal(state!.calls.createReview.length, 1);
    assert.match(state!.comments[0].body, /Artifact: `art_from_list`/);

    // Duplicate hook fire for the same (pullNumber, headSha, artifactId) is deduplicated via KV.
    await turnCompleted(event, ctx);
    assert.equal(state!.calls.createComment.length, 1);
    assert.equal(state!.calls.updateComment.length, 0);
    assert.equal(state!.calls.createReview.length, 1);

    // A new artifactId for the same PR/headSha updates the comment in place.
    await kv.put(`proposal:${ctx.session.id}`, sampleReview({ artifactId: "art_newer" }));
    await turnCompleted(event, ctx);
    assert.equal(state!.calls.updateComment.length, 1);
    assert.match(state!.comments[0].body, /Artifact: `art_newer`/);
  });

  // Pin mismatch prevents posting.
  await withEnv("GITHUB_POST_REVIEW", "1", async () => {
    const { ctx, kv, getOctokitCalls } = createHookContext({
      continuationKey: `cont:github-pr:${repository}#999`,
    });
    await kv.put(`proposal:${ctx.session.id}`, sampleReview({ pullNumber: 2 }));
    await turnCompleted(event, ctx);
    assert.equal(getOctokitCalls(), 0);
  });

  // Network/API errors soft-fail without throwing and without poisoning KV dedupe.
  await withEnv("GITHUB_POST_REVIEW", "1", async () => {
    const { gh, state } = createStubGitHub({ failCreateComment: new Error("502 Bad Gateway") });
    const { ctx, kv } = createHookContext({ gh });
    await kv.put(`proposal:${ctx.session.id}`, sampleReview());

    await assert.doesNotReject(async () => {
      await turnCompleted(event, ctx);
    });
    assert.equal(state.calls.createComment.length, 1);
    assert.equal(await kv.get(`feedback-posted:2:${HEAD_SHA}`), undefined);
  });
});

test("propose_change KV handoff flows cleanly into the github-feedback hook", async () => {
  const kv = createMemoryKv();
  const { gh, state } = createStubGitHub();
  const pull = {
    number: 2,
    state: "open",
    draft: false,
    changed_files: 1,
    base: { sha: BASE_SHA, repo: { full_name: repository } },
    head: { sha: HEAD_SHA, repo: { full_name: repository } },
  };
  const fileSha = "92bb3f0ebeb6d175a2cf1bc19996c28593218fbe";
  const blobs = new Map<string, string>();
  const makeEntry = (filePath: string, sha: string, text: string) => {
    blobs.set(sha, text);
    return { path: filePath, sha, type: "blob", mode: "100644", size: Buffer.byteLength(text) };
  };
  const baseEntries = sources.map((filePath, i) =>
    makeEntry(filePath, String(i).repeat(40), readFileSync(join(appCheckout, filePath), "utf8")),
  );
  const headEntry = makeEntry(migrationPath, fileSha, incomingSql);

  const combinedOctokit = {
    rest: {
      ...gh.rest,
      pulls: {
        ...gh.rest.pulls,
        get: async () => ({ data: pull }),
      },
      git: {
        getTree: async ({ tree_sha }: { tree_sha: string }) => ({
          data: { tree: tree_sha === BASE_SHA ? baseEntries : [headEntry], truncated: false },
        }),
        getBlob: async ({ file_sha }: { file_sha: string }) => {
          const buf = Buffer.from(blobs.get(file_sha)!);
          return { data: { sha: file_sha, size: buf.length, encoding: "base64", content: buf.toString("base64") } };
        },
      },
    },
  };

  await kv.put(reviewKey({ pullNumber: 2, baseSha: BASE_SHA, headSha: HEAD_SHA }), {
    files: [{ filename: migrationPath, status: "added", sha: fileSha }],
  });

  const toolCtx = {
    session: { id: "sess_e2e", channelId: "github", continuationKey: `cont:github-pr:${repository}#2` },
    host: { kv, github: { getOctokit: async () => combinedOctokit } },
    artifacts: {
      async tag() {
        return { id: "art_e2e" };
      },
    },
  } as unknown as ToolContext;

  const inspected = await inspect.execute!({} as never, toolCtx) as { inspectionId: string };
  for (const filePath of sources.filter((s) => s !== "app/db/schema.sql")) {
    await readRepoFile.execute!({ path: filePath } as never, toolCtx);
  }
  await propose.execute!(
    {
      inspectionId: inspected.inspectionId,
      verdict: "changes_requested",
      sql: SAFE_SQL,
      signedCents: true,
      dualWrite: true,
      findings: [
        "app/db/schema.sql:4 exceeds the integer range at app/migrations/invoice-cents.sql:1 after conversion.",
        "app/migrations/invoice-cents.sql:2 blocks credits from app/services/legacy-queries.mjs:27 on backfill.",
        "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 share app/services/http.mjs:3.",
      ],
      plan: [
        "Expand with nullable bigint column and dual-write.",
        "Backfill in batches, verify parity, then switch reads.",
      ],
    } as never,
    toolCtx,
  );

  await withEnv("GITHUB_POST_REVIEW", "1", async () => {
    const { ctx } = createHookContext({
      sessionId: "sess_e2e",
      kv,
      gh: combinedOctokit as unknown as FeedbackGitHubClient,
    });
    await githubFeedbackHook.events["turn.completed"]!(turnCompletedEvent("sess_e2e"), ctx);
  });

  assert.equal(state.calls.createComment.length, 1);
  assert.equal(state.calls.createReview.length, 1);
  assert.match(state.comments[0].body, /<!-- migration-release-agent:review:2 -->/);
  assert.match(state.comments[0].body, /Artifact: `art_e2e`/);
  assert.match(state.comments[0].body, /### Suggested Safer SQL/);
});
