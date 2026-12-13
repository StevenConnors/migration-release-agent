import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { defineTool } from "@grok/agent-sdk/tools";
import pg from "pg";
import * as z from "zod/v4";
import { appRoot, loadLegacy, type CompatCheck } from "../lib/app-root.js";
import { classifyMigration, type LegacyContract } from "../lib/classify.js";
import { DEFAULT_RELEASE_URL, dropDatabase, quote, runStatements, withClient, withDatabase } from "../lib/db.js";
import {
  inspectionState,
  MAX_SOURCE_BYTES,
  withSessionLock,
  type ProbeResult,
  type RehearsalSummary,
} from "../lib/proposal.js";
import { diffSchemas, expandViolations, snapshotSchema } from "../lib/schema.js";
import { asList, asNode, parseStatements, stringValues } from "../lib/sql-parse.js";
import { runCompatChecks } from "../lib/verify.js";

const ProbeInput = z.strictObject({
  label: z.string().trim().min(1).max(120).describe("Short label describing what this probe checks."),
  sql: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .describe("SQL DML/query statement(s) to run inside a rolled-back transaction on the migrated shadow DB."),
});

const Input = z.strictObject({
  sql: z
    .string()
    .trim()
    .min(1)
    .max(MAX_SOURCE_BYTES)
    .optional()
    .describe("Migration SQL to rehearse. Omit to rehearse the inspected incoming SQL."),
  probes: z
    .array(ProbeInput)
    .max(10)
    .optional()
    .describe("Optional rolled-back SQL probes (SELECT/INSERT/UPDATE/DELETE) run against the migrated shadow DB."),
});

const ALLOWED_PROBE_KINDS = new Set(["SelectStmt", "InsertStmt", "UpdateStmt", "DeleteStmt"]);
const BLOCKED_PROBE_FUNCS = new Set([
  "pg_read_file",
  "pg_read_binary_file",
  "pg_ls_dir",
  "pg_stat_file",
  "pg_terminate_backend",
  "pg_cancel_backend",
  "pg_reload_conf",
  "pg_rotate_logfile",
  "pg_sleep",
  "pg_sleep_for",
  "pg_sleep_until",
  "lo_import",
  "lo_export",
  "dblink",
  "dblink_exec",
  "dblink_connect",
  "set_config",
]);

function findBlockedFunctions(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) findBlockedFunctions(item, found);
    return found;
  }
  const node = asNode(value);
  if (!node) return found;
  const fn = asNode(node.FuncCall);
  if (fn) {
    const names = stringValues(fn.funcname);
    const fnName = (names[names.length - 1] ?? "").toLowerCase();
    if (BLOCKED_PROBE_FUNCS.has(fnName)) found.push(fnName);
    for (const arg of asList(fn.args)) findBlockedFunctions(arg, found);
    return found;
  }
  for (const child of Object.values(node)) findBlockedFunctions(child, found);
  return found;
}

async function validateProbes(probes: Array<{ label: string; sql: string }>): Promise<Array<{ label: string; statements: string[] }>> {
  const validated: Array<{ label: string; statements: string[] }> = [];
  for (const probe of probes) {
    const parsed = await parseStatements(probe.sql);
    if (parsed.length === 0 || parsed.length > 3) {
      throw new Error(`Probe "${probe.label}" must contain 1 to 3 DML/SELECT statements.`);
    }
    for (const stmt of parsed) {
      if (!ALLOWED_PROBE_KINDS.has(stmt.kind)) {
        throw new Error(`Probe "${probe.label}" rejected: ${stmt.kind} is not allowed in probes.`);
      }
      const blocked = findBlockedFunctions(stmt.node);
      if (blocked.length > 0) {
        throw new Error(`Probe "${probe.label}" rejected: function ${blocked[0]} is not allowed.`);
      }
    }
    validated.push({ label: probe.label, statements: parsed.map((s) => s.sql) });
  }
  return validated;
}

async function connectAdmin(adminUrl: string): Promise<pg.Client | null> {
  const client = new pg.Client({ connectionString: adminUrl, connectionTimeoutMillis: 2000 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.query("SELECT 1");
    return client;
  } catch {
    await client.end().catch(() => {});
    return null;
  }
}

async function readLocalText(relPath: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(appRoot(), relPath), "utf8");
  } catch {
    return undefined;
  }
}

function shadowBaseUrl(): string {
  return process.env.SHADOW_DATABASE_URL ?? process.env.RELEASE_DATABASE_URL ?? DEFAULT_RELEASE_URL;
}

export default defineTool({
  description:
    "Rehearse a SQL migration on a fresh, disposable PostgreSQL shadow database built from the inspected schema and seed data. Verifies expand rules, compatibility queries, optional rolled-back probes, and rollback SQL. Never touches release or prod.",
  inputSchema: Input,
  effect: "read",
  async execute(input, ctx) {
    const prior = inspectionState.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
    const sql = input.sql ?? (prior.success ? prior.data.incomingSql : undefined);
    if (!sql) {
      throw new Error("Provide sql or call inspect_change first.");
    }

    const validatedProbes = await validateProbes(input.probes ?? []);

    const localSchema = await readLocalText("db/schema.sql");
    const schemaSql = (prior.success ? prior.data.baseSchemaSql : undefined) ?? localSchema;
    const seedSql = (prior.success ? prior.data.baseSeedSql : undefined) ?? (await readLocalText("fixtures/seed.sql"));

    let legacyContract: LegacyContract = prior.success && prior.data.legacyContract ? prior.data.legacyContract : {};
    let compatChecks: CompatCheck[] = [];
    // Only import local app compatChecks when running locally or when the base schema matches the local checkout.
    if (!prior.success || prior.data.pin === null || (schemaSql && localSchema && schemaSql === localSchema)) {
      try {
        const legacy = await loadLegacy();
        if (Object.keys(legacyContract).length === 0) legacyContract = legacy.contract;
        compatChecks = legacy.checks;
      } catch {
        // Fallback to empty checks if app checkout is unavailable.
      }
    }

    const plan = await classifyMigration(sql, legacyContract);
    const saveRehearsal = async (summary: RehearsalSummary) => {
      if (!prior.success) return;
      await withSessionLock(ctx.session.id, async () => {
        const latest = inspectionState.safeParse(await ctx.host.kv.get(`inspection:${ctx.session.id}`));
        if (!latest.success || latest.data.inspectionId !== prior.data.inspectionId) return;
        await ctx.host.kv.put(`inspection:${ctx.session.id}`, { ...latest.data, rehearsal: summary });
      });
    };

    if (!plan.deployable) {
      const problems = plan.statements
        .filter((s) => s.category !== "expand")
        .map((s) => `[${s.category}] ${s.reason}${s.remedy ? ` Remedy: ${s.remedy}` : ""}`);
      const detail = `Refused at classify (${plan.phase}): ${problems.join(" ")}`;
      await saveRehearsal({
        ok: false,
        phase: plan.phase,
        deployable: false,
        sqlSha256: plan.sha256,
        problems,
        probeResults: [],
        detail,
      });
      return {
        ok: false,
        phase: plan.phase,
        deployable: false,
        statements: plan.statements,
        problems,
        probeResults: [] as ProbeResult[],
        detail,
      };
    }

    if (!schemaSql) {
      throw new Error("Baseline schema (app/db/schema.sql) is unavailable for shadow rehearsal.");
    }

    const baseUrl = shadowBaseUrl();
    const adminUrl = withDatabase(baseUrl, "postgres");
    const admin = await connectAdmin(adminUrl);
    if (!admin) {
      const detail = "Local Postgres unavailable";
      await saveRehearsal({
        ok: false,
        skipped: true,
        phase: plan.phase,
        deployable: plan.deployable,
        sqlSha256: plan.sha256,
        problems: [],
        probeResults: [],
        detail,
      });
      return {
        ok: false,
        skipped: true,
        phase: plan.phase,
        deployable: plan.deployable,
        statements: plan.statements,
        problems: [] as string[],
        probeResults: [] as ProbeResult[],
        detail,
      };
    }

    const shadowName = `rehearse_${process.pid}_${randomBytes(6).toString("hex")}`;
    const shadowUrl = withDatabase(baseUrl, shadowName);
    try {
      await admin.query(`CREATE DATABASE ${quote(shadowName)}`);
    } finally {
      await admin.end().catch(() => {});
    }

    const problems: string[] = [];
    const probeResults: ProbeResult[] = [];
    let detail = "";

    try {
      await withClient(shadowUrl, async (shadow) => {
        await shadow.query(schemaSql);
        if (seedSql) await shadow.query(seedSql);

        const before = await snapshotSchema(shadow);
        try {
          await runStatements(shadow, plan.executable, { transactional: !plan.concurrent });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          problems.push(`Migration failed on shadow DB: ${message}`);
          detail = problems[0];
          return;
        }

        const after = await snapshotSchema(shadow);
        problems.push(...expandViolations(before, after, legacyContract));

        if (compatChecks.length > 0) {
          const compatFailures = await runCompatChecks(shadow, compatChecks);
          problems.push(...compatFailures.map((line) => `Release app query broke: ${line}.`));
        }

        for (const probe of validatedProbes) {
          await shadow.query("BEGIN");
          try {
            await shadow.query("SET LOCAL statement_timeout = '3s'");
            await shadow.query("SET LOCAL lock_timeout = '2s'");
            let lastRes: pg.QueryResult | undefined;
            for (const stmt of probe.statements) {
              lastRes = await shadow.query(stmt);
            }
            const rows =
              lastRes?.command === "SELECT"
                ? lastRes.rows.slice(0, 5).map((row) =>
                    Object.fromEntries(
                      Object.entries(row as Record<string, unknown>).map(([k, v]) => [
                        k,
                        v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean"
                          ? v
                          : String(v),
                      ]),
                    ),
                  )
                : undefined;
            const entry: ProbeResult = {
              label: probe.label,
              ok: true,
              ...(typeof lastRes?.rowCount === "number" ? { rowCount: lastRes.rowCount } : {}),
              ...(rows ? { rows } : {}),
            };
            probeResults.push(entry);
          } catch (error) {
            const err = error as Error & { code?: string; constraint?: string };
            probeResults.push({
              label: probe.label,
              ok: false,
              error: err.message,
              ...(err.code ? { code: err.code } : {}),
              ...(err.constraint ? { constraint: err.constraint } : {}),
            });
          } finally {
            await shadow.query("ROLLBACK").catch(() => {});
          }
        }

        const rollbackConcurrent = plan.rollbackSql.some((s) => /\bCONCURRENTLY\b/i.test(s));
        try {
          await runStatements(shadow, plan.rollbackSql, { transactional: !rollbackConcurrent });
          const restored = diffSchemas(before, await snapshotSchema(shadow), { ignoreValidation: true });
          if (restored.length > 0) {
            problems.push(`Rollback does not restore the schema: ${restored.slice(0, 4).join("; ")}.`);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          problems.push(`Rollback failed on shadow DB: ${message}`);
        }
      });

      const failedProbes = probeResults.filter((p) => !p.ok);
      const ok = problems.length === 0 && failedProbes.length === 0;
      if (!detail) {
        if (ok) {
          const probePart = probeResults.length > 0 ? `, ${probeResults.length} probe(s) passed` : "";
          detail = `Shadow rehearsal passed: applied cleanly, ${compatChecks.length} compat check(s) passed${probePart}, and rollback restored the schema.`;
        } else {
          const parts: string[] = [];
          if (problems.length > 0) parts.push(`${problems.length} schema/compat problem(s)`);
          if (failedProbes.length > 0) parts.push(`${failedProbes.length} failed probe(s)`);
          detail = `Shadow rehearsal found ${parts.join(" and ")}.`;
        }
      }

      await saveRehearsal({
        ok,
        phase: plan.phase,
        deployable: plan.deployable,
        sqlSha256: plan.sha256,
        problems,
        probeResults,
        detail,
      });

      return {
        ok,
        phase: plan.phase,
        deployable: plan.deployable,
        statements: plan.statements,
        problems,
        probeResults,
        detail,
      };
    } finally {
      await dropDatabase(shadowUrl).catch(() => {});
    }
  },
});
