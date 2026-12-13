import { createHash } from "node:crypto";
import type { ToolContext } from "@grok/agent-sdk/tools";
import * as z from "zod/v4";
import { appSource } from "./app-source.js";

export const repository: string = appSource.repository;
const [owner, name] = repository.split("/");
export const repo = { owner, repo: name };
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

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const pin = z.object({ pullNumber: z.number().int().positive(), baseSha: sha, headSha: sha });
export type Pin = z.infer<typeof pin>;
export type GitHub = Awaited<ReturnType<ToolContext["host"]["github"]["getOctokit"]>>;

// The event is a wake-up, not the authority for the diff or its revisions.
export async function currentPull(gh: GitHub, pullNumber: number): Promise<Pin | null> {
  const { data: pr } = await gh.rest.pulls.get({ ...repo, pull_number: pullNumber });
  if (pr.number !== pullNumber || pr.state !== "open" || pr.draft || pr.changed_files !== 1 ||
      pr.base.repo.full_name !== repository || pr.head.repo?.full_name !== repository ||
      pr.base.sha === pr.head.sha) return null;
  return pin.parse({ pullNumber, baseSha: pr.base.sha, headSha: pr.head.sha });
}

export function reviewKey({ pullNumber, baseSha, headSha }: Pin) {
  return `invoice-review:${pullNumber}:${baseSha}:${headSha}`;
}

export function digest(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function excerpt(path: string, text: string) {
  if (!text || text.length > 32_768 || text.includes("\0")) throw new Error(`Invalid source: ${path}`);
  const lines = text.split("\n").flatMap((line, i) => {
    // Only the released request/query path; omit connection config and candidate wiring.
    if (path === "app/services/http.mjs" &&
        !/legacy-queries|startService|req\.method|query\(.*(?:listInvoices|insertInvoice|updateAmount)|body\.amount_dollars/.test(line)) {
      return [];
    }
    return line.trim() ? [{ line: i + 1, text: line.trim() }] : [];
  });
  if (!lines.length) throw new Error(`Missing evidence: ${path}`);
  return { path, lines };
}

export const inspection = z.object({
  pin: pin.nullable(),
  inspectionId: z.string(),
  evidence: z.array(z.object({
    path: z.string(),
    lines: z.array(z.object({ line: z.number(), text: z.string() })),
  })),
});

const text = z.string().trim().min(1).max(750).regex(/^[^\x00-\x1f\x7f]+$/);
const handoff = z.object({
  sql: z.string().max(256),
  findings: z.array(text).min(1).max(12),
  signedCents: z.literal(true).optional(),
  dualWrite: z.literal(true).optional(),
});

// This boundary is also called on downloaded JSON. Only the normalized SQL
// and plain findings cross it; never trust an artifact's code or other fields.
export function validateProposal(value: unknown): { sql: string; findings: string[] } {
  const { sql, findings } = handoff.parse(value);
  const normalized = sql.trim().replace(/\s+/g, " ").replace(/ ;$/, ";");
  if (normalized !== "ALTER TABLE invoices ADD COLUMN amount_cents bigint;") {
    throw new Error("Unsupported SQL: expected one nullable signed 64-bit cents expansion.");
  }
  return { sql: normalized, findings };
}

export const proposalInput = z.strictObject({
  inspectionId: z.string().describe("Copy the inspectionId from this session's inspect_change result."),
  sql: handoff.shape.sql.describe("Your complete replacement migration SQL, including the semicolon."),
  signedCents: z.boolean().describe("Should cents support negative amounts?"),
  dualWrite: z.boolean().describe("Should inserts and updates write both representations?"),
  findings: handoff.shape.findings.describe("Each finding must cite inspected evidence as app/path:line."),
  plan: z.array(text).min(2).max(12).describe("Ordered rollout, verification and rollback steps."),
});

export function checkCitations(findings: string[], evidence: ReturnType<typeof excerpt>[]) {
  const available = new Set(evidence.flatMap(({ path, lines }) => lines.map(({ line }) => `${path}:${line}`)));
  const cited = new Set<string>();
  for (const finding of findings) {
    const refs = finding.match(/\bapp\/[\w./-]+:\d+\b/g);
    if (!refs || refs.some((ref) => !available.has(ref))) {
      throw new Error("Cite an inspected app/path:line in every finding; use only displayed lines.");
    }
    for (const ref of refs) cited.add(ref.split(":")[0]);
  }
  for (const path of [migrationPath, ...sources]) {
    if (!cited.has(path)) throw new Error(`Missing evidence citation for ${path}.`);
  }
}
