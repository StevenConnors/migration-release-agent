import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod/v4";
import { adapterDir, appRoot } from "../bot/lib/app-root.js";
import { appSource } from "../bot/lib/app-source.js";
import { agentActivity, followSessionEvents, formatActivity, modelId, parseTrace } from "./activity.js";
import {
  checkCitations, digest, excerpt, incomingSql, isSafeAppPath, migrationPath, readNumberedLines, repository, sources, validateProposal,
} from "../bot/lib/proposal.js";

// The one-file request used to build this Cloud Agent example. The default
// recording contains no SDK trajectory and must never be labeled a live turn.
const { pullNumber, baseSha, headSha } = appSource;
const request = { pullNumber, baseSha, headSha };
const saved = {
  sql: "ALTER TABLE invoices ADD COLUMN amount_cents bigint;",
  findings: [
    "app/migrations/invoice-cents.sql:2 would reject the credit note at app/services/legacy-queries.mjs:27 during backfill.",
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

function sdkTurn(sdk: string, args: string[]) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(sdk, args, { timeout: 210_000, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 4_000_000) child.kill();
    });
    child.on("error", reject);
    child.on("close", (code, signal) => code === 0 ? resolve(stdout) :
      reject(new Error(`SDK turn failed (${signal ?? `exit ${code}`}). Release remains closed.`)));
  });
}

export async function liveProposal() {
  const sdk = path.resolve("node_modules/.bin/agent-sdk");
  const args = ["run", "--dir", ".", "--json", "--no-stream", "--message",
    "Investigate the incoming migration to store invoice amounts in cents. Preserve existing behavior. Prepare a reviewable proposal."];
  const preview = execFileSync(sdk, [...args, "--no-trace", "--dry-run"], {
    encoding: "utf8", timeout: 210_000, maxBuffer: 4_000_000, stdio: ["ignore", "pipe", "inherit"],
  });
  if (!parseSdkOutput(preview).dryRun) throw new Error("SDK preview failed.");
  const stamp = Date.now();
  const trace = `.agent-serve/traces/invoice-${stamp}.ndjson`;
  mkdirSync(".agent-serve/traces", { recursive: true });
  console.log(`[agent] Grok SDK turn started · ${modelId} · trace ${trace}`);
  // Like the SDK default, a fresh state root outside the repository, but one we
  // can follow while the turn runs.
  const stateRoot = mkdtempSync(path.join(tmpdir(), "invoice-sdk-"));
  const progress = followSessionEvents(stateRoot, stamp, line => console.log(line));
  let stdout: string, printed: number;
  try {
    stdout = await sdkTurn(sdk, [...args, "--state-root", stateRoot, "--trace", trace]);
  } finally {
    printed = progress.stop();
    rmSync(stateRoot, { recursive: true, force: true });
  }
  const result = parseSdkOutput(stdout);
  const proposal = fromTrajectory(result);
  validateProposal(proposal);
  const activity = agentActivity(result, existsSync(trace) ? parseTrace(readFileSync(trace, "utf8")) : []);
  if (activity) {
    const lines = formatActivity(activity).split("\n");
    console.log((printed === activity.steps.length ? lines.slice(0, 1) : lines).join("\n"));
  } else console.log("[agent] No activity record could be derived from this trajectory.");
  const file = `.agent-serve/invoice-${stamp}.json`;
  writeFileSync(file, JSON.stringify({ ...proposal, agentActivity: activity ?? undefined }, null, 2),
    { mode: 0o600, flag: "wx" });
  console.log(`SDK review complete. Resume with --proposal ${path.resolve(file)}`);
  return file;
}

export function candidate(github = false, artifact?: string) {
  if (process.env.APP_DIR || process.env.RELEASE_DATABASE_URL) {
    throw new Error("Migration runs only against the pinned app checkout and a fresh local database. Unset APP_DIR and RELEASE_DATABASE_URL.");
  }
  if (git("rev-parse", "HEAD") !== request.baseSha || git("status", "--porcelain")) {
    throw new Error(`The app checkout must be ${appSource.repository} at ${request.baseSha.slice(0, 12)} with no local changes. Run ./demo to restore it.`);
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
  const generalized = typeof input.verdict === "string";
  const citationEvidence = generalized
    ? [readNumberedLines(migrationPath, incomingSql)]
    : [...evidence];
  const knownPaths = new Set(citationEvidence.map(e => e.path));
  for (const finding of findings) {
    for (const ref of finding.match(/\bapp\/[\w./-]+:\d+\b/g) ?? []) {
      const file = ref.slice(0, ref.lastIndexOf(":"));
      if (knownPaths.has(file) || !isSafeAppPath(file)) continue;
      try {
        const text = github ? git("show", `${request.baseSha}:${file}`) : local(file);
        citationEvidence.push(readNumberedLines(file, text));
        knownPaths.add(file);
      } catch {
        // Leave missing/non-existent paths unpopulated so checkCitations rejects them.
      }
    }
  }
  const requiredPaths = generalized
    ? [migrationPath, "app/db/schema.sql"]
    : [migrationPath, ...sources];
  checkCitations(findings, citationEvidence, requiredPaths);
  const adapter = readFileSync(path.join(adapterDir("invoice-cents"), "amounts.mjs"), "utf8");
  if (artifact) {
    const pin = github ? request : null;
    const validInspectionIds = new Set([
      digest(JSON.stringify({ pin, evidence })),
      // Generalized GitHub inspect_change seeds initial evidence with the migration file and schema.sql,
      // then loads additional files via read_repo_file.
      digest(JSON.stringify({ pin, evidence: evidence.slice(0, 2) })),
    ]);
    if (!validInspectionIds.has(input.inspectionId) ||
        input.adapter?.sha256 !== digest(adapter) || input.repository !== repository ||
        input.signedCents !== true || input.dualWrite !== true) {
      throw new Error("The supplied proposal does not match these sources and adapter.");
    }
  }
  const patch = [
    `--- a/${migrationPath}`, `+++ b/${migrationPath}`, "@@ -1,2 +1 @@",
    ...incomingSql.trimEnd().split("\n").map(line => `-${line}`), `+${sql}`, "",
  ].join("\n");
  const files = [...sources, "app/fixtures/seed.sql"];
  const hash = digest(JSON.stringify({ request, evidence, sql, findings, adapter, files: files.map(local) }));
  return { request, repository, github, imported: !!artifact, hash, sql, findings, patch, adapter, incomingSql };
}
export type Candidate = ReturnType<typeof candidate>;
