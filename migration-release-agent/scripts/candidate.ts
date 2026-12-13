import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod/v4";
import { appRoot } from "../bot/lib/app-root.js";
import {
  checkCitations, digest, excerpt, incomingSql, migrationPath, repository, sources, validateProposal,
} from "../bot/lib/proposal.js";

// The one-file request used to build this Cloud Agent example. The default
// recording contains no SDK trajectory and must never be labeled a live turn.
const request = {
  pullNumber: 2,
  baseSha: "aaa4bdcab8c11829c35e99efc04572653f563bbf",
  headSha: "86dfa7a5079fedc44c785f7a4246ea23a93d634a",
};
const saved = {
  sql: "ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
  findings: [
    "app/migrations/invoice-cents.sql:2 would reject the credit note at app/services/legacy-queries.mjs:33 during backfill.",
    "app/db/schema.sql:4 permits $25,000,000. Its 2,500,000,000 cents exceed the integer at app/migrations/invoice-cents.sql:1.",
    "app/services/billing/server.mjs:3 and app/services/invoicing/server.mjs:3 use app/services/http.mjs:3. Update the shared writer before switching either reader.",
  ],
  signedCents: true, dualWrite: true,
};
const local = (file: string) => readFileSync(path.join(appRoot(), "..", file), "utf8");

function git(...args: string[]) {
  return execFileSync("git", args, {
    cwd: appRoot(), encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "inherit"],
  }).trimEnd();
}

// Consume only a successful inspection and proposal, never free-form text.
export function fromTrajectory(value: unknown) {
  const call = z.object({ toolName: z.string(), isError: z.boolean(), output: z.unknown() });
  const { trajectory } = z.object({
    ok: z.literal(true),
    trajectory: z.object({ ok: z.literal(true), turns: z.array(z.object({ toolCalls: z.array(call) })) }),
  }).parse(value);
  const calls = trajectory.turns.flatMap(t => t.toolCalls).filter(c => !c.isError);
  const names = calls.map(c => c.toolName);
  const inspection = names.lastIndexOf("inspect_change");
  const staged = names.lastIndexOf("propose_change");
  if (inspection === -1 || staged <= inspection) throw new Error("No reviewed candidate. Release remains closed.");
  const output = calls[staged].output;
  return typeof output === "string" ? JSON.parse(output) : output;
}

// The local runtime can emit timestamped diagnostics to stdout even with
// --json --no-stream. Skip only leading log records, never hunt for nested JSON.
export function parseSdkOutput(stdout: string) {
  const lines = stdout.trim().split(/\r?\n/);
  const first = lines.findIndex(line => !/^\d{2}:\d{2}:\d{2}\.\d{3} (?:INFO|DEBUG|WARN)\s+/.test(line));
  if (first < 0) throw new Error("Missing SDK response.");
  return JSON.parse(lines.slice(first).join("\n"));
}

export function liveProposal() {
  const sdk = path.resolve("node_modules/.bin/agent-sdk");
  const args = ["run", "--dir", ".", "--json", "--no-stream", "--no-trace", "--message",
    "Investigate the incoming migration to store invoice amounts in cents. Preserve existing behavior. Prepare a reviewable proposal."];
  function run(extra: string[]) {
    const result = execFileSync(sdk, [...args, ...extra], {
      encoding: "utf8", timeout: 210_000, maxBuffer: 4_000_000, stdio: ["ignore", "pipe", "inherit"],
    });
    return parseSdkOutput(result);
  }
  if (!run(["--dry-run"]).dryRun) throw new Error("SDK preview failed.");
  const proposal = fromTrajectory(run([]));
  validateProposal(proposal);
  const file = `.agent-serve/invoice-${Date.now()}.json`;
  mkdirSync(".agent-serve", { recursive: true });
  writeFileSync(file, JSON.stringify(proposal, null, 2), { mode: 0o600, flag: "wx" });
  console.log(`SDK review complete. Resume with --proposal ${path.resolve(file)}`);
  return file;
}

export function candidate(github = false, artifact?: string) {
  if (process.env.APP_DIR || process.env.RELEASE_DATABASE_URL) {
    throw new Error("Migration runs only against the bundled app and a fresh local database. Unset APP_DIR and RELEASE_DATABASE_URL.");
  }
  const input = artifact ? JSON.parse(readFileSync(artifact, "utf8")) : saved;
  const { sql, findings } = validateProposal(input);
  if (github) {
    git("fetch", "--quiet", "origin", `refs/pull/${request.pullNumber}/head`);
    if (git("rev-parse", "FETCH_HEAD") !== request.headSha ||
        git("diff", "--name-only", request.baseSha, request.headSha) !== migrationPath ||
        git("show", `${request.headSha}:${migrationPath}`) !== incomingSql.trimEnd()) {
      throw new Error("The pinned PR changed. Review the new version before continuing.");
    }
  }
  const evidence = [
    excerpt(migrationPath, incomingSql),
    ...sources.map(file => excerpt(file, github ? git("show", `${request.baseSha}:${file}`) : local(file))),
  ];
  checkCitations(findings, evidence);
  const adapter = local("app/services/amounts.mjs");
  if (artifact) {
    const pin = github ? request : null;
    if (input.inspectionId !== digest(JSON.stringify({ pin, evidence })) ||
        input.adapter?.sha256 !== digest(adapter) || input.repository !== repository ||
        input.signedCents !== true || input.dualWrite !== true) {
      throw new Error("The supplied proposal does not match these sources and adapter.");
    }
  }
  const patch = [
    `--- a/${migrationPath}`, `+++ b/${migrationPath}`, "@@ -1,2 +1 @@",
    ...incomingSql.trimEnd().split("\n").map(line => `-${line}`), `+${sql}`, "",
  ].join("\n");
  const files = [...sources, "app/fixtures/seed.sql", "app/services/amounts.mjs"];
  const hash = digest(JSON.stringify({ request, evidence, sql, findings, files: files.map(local) }));
  return { request, repository, github, imported: !!artifact, hash, sql, findings, patch, adapter, incomingSql };
}
export type Candidate = ReturnType<typeof candidate>;
