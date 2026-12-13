import { createHash } from "node:crypto";
import type { ToolContext } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { appSource } from "./app-source.js";
import { classifyMigration, type Classification, type LegacyContract } from "./classify.js";

export const repository: string = appSource.repository;
const [owner, name] = repository.split("/");
export const repo = { owner, repo: name };

// Default local playground scenario (used by scripts/candidate.ts, local playground
// mode in inspect_change/propose_change, and existing rollout tests).
export const migrationPath = "app/migrations/invoice-cents.sql";
export const incomingSql =
  "ALTER TABLE invoices ADD COLUMN amount_cents integer;\n" +
  "ALTER TABLE invoices ADD CONSTRAINT invoices_amount_cents_nonneg CHECK (amount_cents >= 0) NOT VALID;\n";

export const sources = [
  "app/db/schema.sql",
  "app/services/billing/server.mjs",
  "app/services/invoicing/server.mjs",
  "app/services/http.mjs",
  "app/services/legacy-queries.mjs",
] as const;

export const MAX_SOURCE_BYTES = 32_768;

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const pin = z.object({ pullNumber: z.number().int().positive(), baseSha: sha, headSha: sha });
export type Pin = z.infer<typeof pin>;
export type GitHub = Awaited<ReturnType<ToolContext["host"]["github"]["getOctokit"]>>;

export const admittedFile = z.object({
  filename: z.string(),
  status: z.enum(["added", "modified"]),
  sha,
});
export type AdmittedFile = z.infer<typeof admittedFile>;

export const admittedRevision = z.object({
  files: z.array(admittedFile).min(1),
});
export type AdmittedRevision = z.infer<typeof admittedRevision>;

export function hasPathTraversal(filePath: string): boolean {
  return (
    !filePath ||
    filePath.length > 256 ||
    filePath.startsWith("/") ||
    filePath.includes("..") ||
    filePath.includes("\\") ||
    filePath.includes("\0") ||
    filePath.includes("//") ||
    /[\x00-\x1f\x7f]/.test(filePath)
  );
}

export function isSafeAppPath(filePath: string): boolean {
  if (hasPathTraversal(filePath)) return false;
  const segments = filePath.split("/");
  if (segments.length < 2 || segments[0] !== "app") return false;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment === "node_modules" || segment === ".git") {
      return false;
    }
    if (!/^[A-Za-z0-9._-]+$/.test(segment)) return false;
  }
  return true;
}

export function isMigrationPath(filePath: string): boolean {
  if (!isSafeAppPath(filePath)) return false;
  const segments = filePath.split("/");
  if (segments.length < 3 || segments[0] !== "app" || segments[1] !== "migrations") return false;
  const last = segments[segments.length - 1];
  return last.endsWith(".sql") && last.length > 4;
}

// The event is a wake-up, not the authority for the diff or its revisions.
export async function currentPull(gh: GitHub, pullNumber: number): Promise<Pin | null> {
  const { data: pr } = await gh.rest.pulls.get({ ...repo, pull_number: pullNumber });
  if (
    pr.number !== pullNumber ||
    pr.state !== "open" ||
    pr.draft ||
    pr.merged ||
    pr.base.repo.full_name !== repository ||
    pr.head.repo?.full_name !== repository ||
    pr.base.sha === pr.head.sha
  ) {
    return null;
  }
  return pin.parse({ pullNumber, baseSha: pr.base.sha, headSha: pr.head.sha });
}

export async function listPullMigrationFiles(gh: GitHub, pullNumber: number): Promise<AdmittedFile[]> {
  const perPage = 50;
  const maxPages = 6;
  const found: AdmittedFile[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const { data } = await gh.rest.pulls.listFiles({
      ...repo,
      pull_number: pullNumber,
      per_page: perPage,
      page,
    });
    for (const file of data) {
      if (hasPathTraversal(file.filename)) return [];
      if (
        (file.status === "added" || file.status === "modified") &&
        isMigrationPath(file.filename) &&
        typeof file.sha === "string" &&
        /^[0-9a-f]{40}$/.test(file.sha)
      ) {
        found.push({ filename: file.filename, status: file.status, sha: file.sha });
      }
    }
    if (data.length < perPage) break;
  }

  return found.sort((a, b) => a.filename.localeCompare(b.filename));
}

export function reviewKey({ pullNumber, baseSha, headSha }: Pin) {
  return `invoice-review:${pullNumber}:${baseSha}:${headSha}`;
}

export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// Fetch only regular blobs from a pinned Git tree. The contents API alone can follow a symlink.
export async function treeAt(gh: GitHub, ref: string) {
  const { data } = await gh.rest.git.getTree({ ...repo, tree_sha: ref, recursive: "1" });
  if (data.truncated) throw new Error("Cannot verify a truncated repository tree.");
  const tree = new Map(data.tree.map((entry) => [entry.path, entry]));
  return {
    has: (file: string) => tree.has(file),
    listAppFiles(): string[] {
      const files: string[] = [];
      for (const entry of data.tree) {
        if (
          entry.path &&
          entry.type === "blob" &&
          entry.mode === "100644" &&
          typeof entry.size === "number" &&
          entry.size > 0 &&
          entry.size <= MAX_SOURCE_BYTES &&
          isSafeAppPath(entry.path)
        ) {
          files.push(entry.path);
        }
      }
      return files.sort();
    },
    async read(file: string, expectedSha?: string): Promise<string> {
      const entry = tree.get(file);
      if (
        entry?.type !== "blob" ||
        entry.mode !== "100644" ||
        !entry.sha ||
        !entry.size ||
        entry.size > MAX_SOURCE_BYTES ||
        (expectedSha && entry.sha !== expectedSha)
      ) {
        throw new Error(`Unexpected file at ${ref}: ${file}`);
      }
      const { data: blob } = await gh.rest.git.getBlob({ ...repo, file_sha: entry.sha });
      if (blob.sha !== entry.sha || blob.encoding !== "base64" || blob.size !== entry.size) {
        throw new Error(`Unexpected blob: ${file}`);
      }
      const text = Buffer.from(blob.content, "base64").toString("utf8");
      if (!text || text.includes("\0")) throw new Error(`Invalid text blob: ${file}`);
      return text;
    },
  };
}

// Safely extract `export const legacyContract = { table: ["col", ...] };` from source text
// without executing untrusted JavaScript.
export function parseLegacyContract(source: string): LegacyContract {
  const match = /export\s+const\s+legacyContract\s*=\s*\{([\s\S]*?)\}\s*;/.exec(source);
  if (!match) return {};
  const body = match[1];
  const contract: LegacyContract = {};
  const entryRe = /(["']?)([a-zA-Z_][a-zA-Z0-9_.]*)\1\s*:\s*\[([^\]]*)\]/g;
  let entry: RegExpExecArray | null;
  while ((entry = entryRe.exec(body)) !== null) {
    const table = entry[2];
    const cols: string[] = [];
    const strRe = /(["'])([a-zA-Z_][a-zA-Z0-9_]*)\1/g;
    let col: RegExpExecArray | null;
    while ((col = strRe.exec(entry[3])) !== null) cols.push(col[2]);
    if (cols.length > 0) contract[table] = cols;
  }
  return contract;
}

export function excerpt(path: string, text: string) {
  if (!text || Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES || text.includes("\0")) {
    throw new Error(`Invalid source: ${path}`);
  }
  const lines = text.split("\n").flatMap((line, i) => {
    // Only the released request/query path; omit connection config and candidate wiring.
    if (
      path === "app/services/http.mjs" &&
      !/legacy-queries|startService|req\.method|query\(.*(?:listInvoices|insertInvoice|updateAmount)|body\.amount_dollars/.test(line)
    ) {
      return [];
    }
    return line.trim() ? [{ line: i + 1, text: line.trim() }] : [];
  });
  if (!lines.length) throw new Error(`Missing evidence: ${path}`);
  return { path, lines };
}

export function readNumberedLines(path: string, text: string) {
  if (!text || Buffer.byteLength(text, "utf8") > MAX_SOURCE_BYTES || text.includes("\0")) {
    throw new Error(`Invalid source: ${path}`);
  }
  const lines = text.split("\n").flatMap((line, i) =>
    line.trim() ? [{ line: i + 1, text: line.trim() }] : [],
  );
  if (!lines.length) throw new Error(`Missing evidence: ${path}`);
  return { path, lines };
}

export const evidenceFile = z.object({
  path: z.string(),
  lines: z.array(z.object({ line: z.number(), text: z.string() })),
});
export type EvidenceFile = z.infer<typeof evidenceFile>;

const categorySchema = z.enum(["expand", "contract", "backfill", "locking", "unverifiable", "structure"]);

export const statementFindingSchema = z.object({
  index: z.number().int().nonnegative(),
  sql: z.string(),
  kind: z.string(),
  category: categorySchema,
  reason: z.string(),
  remedy: z.string().optional(),
});

export const classificationSummary = z.object({
  sha256: z.string(),
  phase: categorySchema,
  deployable: z.boolean(),
  concurrent: z.boolean(),
  statements: z.array(statementFindingSchema),
  rollbackSql: z.array(z.string()),
});
export type ClassificationSummary = z.infer<typeof classificationSummary>;

export function summarizeClassification(plan: Classification): ClassificationSummary {
  return {
    sha256: plan.sha256,
    phase: plan.phase,
    deployable: plan.deployable,
    concurrent: plan.concurrent,
    statements: plan.statements,
    rollbackSql: plan.deployable ? plan.rollbackSql : [],
  };
}

const probeCellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const probeResultSchema = z.object({
  label: z.string(),
  ok: z.boolean(),
  rowCount: z.number().int().nonnegative().optional(),
  rows: z.array(z.record(z.string(), probeCellSchema)).optional(),
  error: z.string().optional(),
  code: z.string().optional(),
  constraint: z.string().optional(),
});
export type ProbeResult = z.infer<typeof probeResultSchema>;

export const rehearsalSummary = z.object({
  ok: z.boolean(),
  skipped: z.boolean().optional(),
  phase: categorySchema,
  deployable: z.boolean(),
  sqlSha256: z.string(),
  problems: z.array(z.string()),
  probeResults: z.array(probeResultSchema),
  detail: z.string(),
});
export type RehearsalSummary = z.infer<typeof rehearsalSummary>;

export const inspection = z.object({
  pin: pin.nullable(),
  inspectionId: z.string(),
  migrationPath: z.string(),
  migrationPaths: z.array(z.string()).min(1),
  incomingSql: z.string(),
  classification: classificationSummary,
  repoFiles: z.array(z.string()),
  evidence: z.array(evidenceFile),
});
export type Inspection = z.infer<typeof inspection>;

export const inspectionState = inspection.extend({
  baseSchemaSql: z.string().optional(),
  baseSeedSql: z.string().optional(),
  legacyContract: z.record(z.string(), z.array(z.string())).optional(),
  rehearsal: rehearsalSummary.optional(),
});
export type InspectionState = z.infer<typeof inspectionState>;

const text = z.string().trim().min(1).max(750).regex(/^[^\x00-\x1f\x7f]+$/);
const handoff = z.object({
  sql: z.string().max(256),
  findings: z.array(text).min(1).max(12),
  signedCents: z.literal(true).optional(),
  dualWrite: z.literal(true).optional(),
});

// Strict invoice-cents rollout handoff boundary (called by scripts/candidate.ts
// on downloaded JSON). Only the normalized invoice recipe SQL and plain findings
// cross it; never trust an artifact's code or other fields.
export function validateProposal(value: unknown): { sql: string; findings: string[] } {
  const { sql, findings } = handoff.parse(value);
  const normalized = sql.trim().replace(/\s+/g, " ").replace(/ ;$/, ";");
  if (normalized !== "ALTER TABLE invoices ADD COLUMN amount_cents bigint;") {
    throw new Error("Unsupported SQL: expected one nullable signed 64-bit cents expansion.");
  }
  return { sql: normalized, findings };
}

export const reviewVerdict = z.enum(["approve", "changes_requested", "refuse"]);
export type ReviewVerdict = z.infer<typeof reviewVerdict>;

export const proposalInput = z.strictObject({
  inspectionId: z.string().describe("Copy the inspectionId from this session's inspect_change result."),
  verdict: reviewVerdict
    .default("changes_requested")
    .describe(
      "Review verdict: 'approve' if the incoming migration is already a safe expand, 'changes_requested' when providing safer replacement expand SQL, or 'refuse' if it cannot be fixed as a single expand DDL.",
    ),
  sql: z
    .string()
    .max(16_384)
    .nullable()
    .optional()
    .describe(
      "Complete replacement expand migration SQL (without comments or Markdown). Required when verdict is 'changes_requested'; omit or pass null for 'approve' or 'refuse'.",
    ),
  signedCents: z
    .boolean()
    .optional()
    .describe("Optional (invoice-cents migrations): should cents support negative amounts?"),
  dualWrite: z
    .boolean()
    .optional()
    .describe("Optional (invoice-cents migrations): should inserts and updates write both representations?"),
  findings: handoff.shape.findings.describe("Each finding must cite inspected evidence as app/path:line."),
  plan: z.array(text).min(2).max(12).describe("Ordered rollout, verification and rollback steps."),
});
export type ProposalInput = z.infer<typeof proposalInput>;

export function normalizeSql(raw: string): string {
  const trimmed = raw.trim();
  let out = "";
  let inQuote = false;
  let pendingSpace = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "'") {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      out += ch;
      if (inQuote && trimmed[i + 1] === "'") {
        out += trimmed[++i];
      } else {
        inQuote = !inQuote;
      }
    } else if (!inQuote && /\s/.test(ch)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && out.length > 0 && ch !== ";") out += " ";
      pendingSpace = false;
      out += ch;
    }
  }
  return out;
}

function hasSqlCommentOutsideQuotes(sql: string): boolean {
  let inQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") {
        i += 1;
      } else {
        inQuote = !inQuote;
      }
    } else if (!inQuote) {
      if (ch === "-" && sql[i + 1] === "-") return true;
      if (ch === "/" && sql[i + 1] === "*") return true;
    }
  }
  return false;
}

export async function validateReviewProposal(
  input: ProposalInput,
  options: {
    incomingSql: string;
    incomingClassification: ClassificationSummary;
    legacyContract: LegacyContract;
  },
): Promise<{
  verdict: ReviewVerdict;
  sql: string | null;
  sqlClassification: ClassificationSummary | null;
  findings: string[];
}> {
  const verdict = input.verdict;
  const rawSql = input.sql === undefined || input.sql === null ? null : input.sql.trim();

  if (verdict === "approve") {
    if (!options.incomingClassification.deployable) {
      throw new Error(
        `Cannot approve a non-expand migration (${options.incomingClassification.phase}). Use verdict "changes_requested" with safer expand SQL or "refuse".`,
      );
    }
  }

  if (verdict === "changes_requested" && !rawSql) {
    throw new Error("Replacement SQL is required when verdict is changes_requested.");
  }

  if (!rawSql) {
    return {
      verdict,
      sql: null,
      sqlClassification: null,
      findings: input.findings,
    };
  }

  if (hasSqlCommentOutsideQuotes(rawSql)) {
    throw new Error("Replacement SQL must not contain SQL comments.");
  }

  const normalized = normalizeSql(rawSql);
  if (verdict === "changes_requested" && normalized === normalizeSql(options.incomingSql)) {
    throw new Error("Replacement SQL must differ from the incoming migration when verdict is changes_requested.");
  }

  const plan = await classifyMigration(normalized, options.legacyContract);
  if (!plan.deployable || plan.phase !== "expand") {
    const blocking = plan.statements.filter((s) => s.category !== "expand");
    const detail = blocking.map((s) => `[${s.category}] ${s.reason}`).join(" ");
    throw new Error(`Unsupported replacement SQL (${plan.phase}): ${detail || "must be expand-only DDL."}`);
  }

  return {
    verdict,
    sql: normalized,
    sqlClassification: summarizeClassification(plan),
    findings: input.findings,
  };
}

export function checkCitations(
  findings: string[],
  evidence: EvidenceFile[],
  requiredPaths: readonly string[] = [migrationPath, ...sources],
) {
  const available = new Set(evidence.flatMap(({ path, lines }) => lines.map(({ line }) => `${path}:${line}`)));
  const cited = new Set<string>();
  for (const finding of findings) {
    const refs = finding.match(/\bapp\/[\w./-]+:\d+\b/g);
    if (!refs || refs.some((ref) => !available.has(ref))) {
      throw new Error("Cite an inspected app/path:line in every finding; use only displayed lines.");
    }
    for (const ref of refs) cited.add(ref.split(":")[0]);
  }
  for (const required of requiredPaths) {
    if (!cited.has(required)) throw new Error(`Missing evidence citation for ${required}.`);
  }
}

const sessionLocks = new Map<string, Promise<void>>();

/**
 * Serializes read-modify-write updates to per-session KV state (such as
 * `inspection:<sessionId>`) so concurrent `read_repo_file` and
 * `rehearse_migration` tool calls never clobber each other's writes.
 */
export async function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  sessionLocks.set(sessionId, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(sessionId) === chained) {
      sessionLocks.delete(sessionId);
    }
  }
}
