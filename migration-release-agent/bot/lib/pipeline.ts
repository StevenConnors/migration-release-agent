import type pg from "pg";
import { appRoot as defaultAppRoot, listFixtures, loadLegacy, readFixture, type Legacy } from "./app-root.js";
import { classifyMigration, sha256, type Category, type Classification, type StatementFinding } from "./classify.js";
import {
  connect,
  databaseName,
  dropDatabase,
  lockTimeoutMs,
  recreateFromBaseline,
  releaseUrl,
  runStatements,
  withClient,
  withDatabase,
  type StatementError,
} from "./db.js";
import { ensureReleaseDatabase, readLedger, recordMigration, type LedgerEntry } from "./ledger.js";
import { diffSchemas, expandViolations, snapshotSchema, type Snapshot } from "./schema.js";
import { parseStatements } from "./sql-parse.js";
import { bootServices, runCompatChecks } from "./verify.js";

const STAGES = ["load", "classify", "target", "lock", "ledger", "drift", "rehearse", "apply", "verify"] as const;
export type StageName = (typeof STAGES)[number];
export type Stage = { name: StageName; status: "passed" | "failed" | "skipped"; detail: string; ms: number };

export type GateResult = {
  migrationId: string;
  environment: "release" | "prod";
  sha256: string;
  phase: Category | "unknown";
  deployable: boolean;
  deployed: boolean;
  applied: boolean;
  alreadyApplied: boolean;
  retryable: boolean;
  reason: string;
  stages: Stage[];
  statements: StatementFinding[];
  rollbackSql: string[];
};

const RELEASE_LOCK_KEY = 727274001;

export async function runReleaseGate(input: {
  fixture: string;
  environment?: "release" | "prod";
  skipApply?: boolean;
  appRoot?: string;
  url?: string;
}): Promise<GateResult> {
  const root = input.appRoot ?? defaultAppRoot();
  const url = input.url ?? releaseUrl();
  const stages: Stage[] = [];
  const result: GateResult = {
    migrationId: input.fixture,
    environment: input.environment ?? "release",
    sha256: "",
    phase: "unknown",
    deployable: false,
    deployed: false,
    applied: false,
    alreadyApplied: false,
    retryable: false,
    reason: "",
    stages,
    statements: [],
    rollbackSql: [],
  };

  let started = Date.now();
  const record = (name: StageName, status: Stage["status"], detail: string) => {
    stages.push({ name, status, detail, ms: Date.now() - started });
    started = Date.now();
  };
  const finish = (reason: string): GateResult => {
    result.reason = reason;
    for (const name of STAGES) {
      if (!stages.some((s) => s.name === name)) stages.push({ name, status: "skipped", detail: "", ms: 0 });
    }
    return result;
  };

  const fixture = readFixture(input.fixture, root);
  result.sha256 = sha256(fixture.sql);
  record("load", "passed", `prs/${fixture.name}/migration.sql sha256 ${result.sha256.slice(0, 12)}`);

  const legacy = await loadLegacy(root);
  const plan = await classifyMigration(fixture.sql, legacy.contract);
  result.phase = plan.phase;
  result.deployable = plan.deployable;
  result.statements = plan.statements;
  result.rollbackSql = plan.rollbackSql;
  if (!plan.deployable) {
    const blocking = plan.statements.filter((s) => s.category !== "expand");
    record("classify", "failed", blocking.map((s) => `[${s.category}] ${s.reason}`).join(" "));
    return finish(`Refused at classify. The migration is ${plan.phase}, not expand-only.`);
  }
  record("classify", "passed", `${plan.statements.length} expand statement(s)${plan.concurrent ? ", concurrent" : ""}.`);

  if (result.environment === "prod") {
    record("target", "failed", "Prod is closed to this agent.");
    return finish("Prod is closed. This agent deploys expand migrations to release only.");
  }
  if (input.skipApply) {
    record("target", "skipped", "Eval session. The gate stops before the database.");
    return finish("Expand accepted. Eval sessions do not touch the database.");
  }
  record("target", "passed", `release (${databaseName(url)})`);

  let lockClient: pg.Client | undefined;
  let stage: StageName = "lock";
  try {
    await ensureReleaseDatabase(url, root);
    lockClient = await connect(url);
    const { rows } = await lockClient.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [RELEASE_LOCK_KEY]);
    if (!rows[0]?.locked) {
      result.retryable = true;
      record("lock", "failed", "Another deploy holds the release lock.");
      return finish("Another release deploy is running. Nothing was applied. Retry when it finishes.");
    }
    record("lock", "passed", "Holding the release deploy lock.");

    stage = "ledger";
    const ledger = await withClient(url, readLedger);
    const previous = ledger.find((entry) => entry.id === fixture.name);
    if (previous && previous.sha256 !== result.sha256) {
      record("ledger", "failed",
        `Applied ${previous.appliedAt} with sha256 ${previous.sha256.slice(0, 12)}. The file is now ${result.sha256.slice(0, 12)}.`);
      return finish(`prs/${fixture.name} changed after it was applied to release. Ship the change as a new migration.`);
    }
    if (previous) {
      result.alreadyApplied = true;
      record("ledger", "passed", `Already applied ${previous.appliedAt} with the same checksum.`);
      stages.push({ name: "drift", status: "skipped", detail: "Already applied.", ms: 0 });
      stages.push({ name: "rehearse", status: "skipped", detail: "Already applied.", ms: 0 });
      stages.push({ name: "apply", status: "skipped", detail: "Already applied.", ms: 0 });
    } else {
      record("ledger", "passed", `${ledger.length} migration(s) applied before this one.`);
    }

    let releaseBefore: Snapshot | undefined;
    if (!previous) {
      stage = "drift";
      const outcome = await withShadow(url, root, ledger, async (shadow) => {
        releaseBefore = await withClient(url, snapshotSchema);
        const drift = diffSchemas(await snapshotSchema(shadow), releaseBefore);
        if (drift.length > 0) return { drift, rehearsal: null };
        return { drift, rehearsal: await rehearse(shadow, plan, legacy) };
      });
      if (outcome.drift.length > 0) {
        record("drift", "failed", `Release differs from baseline plus ledger: ${outcome.drift.slice(0, 6).join("; ")}`);
        return finish("Release has drifted from its ledger. Someone changed it outside this gate. Nothing was applied.");
      }
      record("drift", "passed", "Release matches baseline plus ledger.");

      stage = "rehearse";
      const rehearsal = outcome.rehearsal!;
      if (rehearsal.problems.length > 0) {
        record("rehearse", "failed", rehearsal.problems.join(" "));
        return finish("Rehearsal on a shadow copy of release failed. Nothing was applied.");
      }
      record("rehearse", "passed", rehearsal.detail);

      stage = "apply";
      try {
        await withClient(url, (client) =>
          runStatements(client, plan.executable, {
            transactional: !plan.concurrent,
            after: plan.concurrent ? undefined : (c) => recordMigration(c, fixture.name, result.sha256, fixture.sql),
          }),
        );
        if (plan.concurrent) await withClient(url, (c) => recordMigration(c, fixture.name, result.sha256, fixture.sql));
      } catch (error) {
        const failure = error as StatementError;
        const busy = failure.code === "55P03";
        result.retryable = busy;
        record("apply", "failed", `Statement ${failure.statementIndex ?? "?"} failed: ${failure.message}`);
        if (plan.concurrent) {
          result.applied = true;
          return finish("A concurrent index build failed part way. Release may hold an INVALID index. Run the rollback SQL, then retry.");
        }
        return finish(busy
          ? `Release table is busy. The lock wait passed ${lockTimeoutMs()}ms and the transaction rolled back. Nothing was applied.`
          : "Release rejected the migration. The transaction rolled back. Nothing was applied.");
      }
      result.applied = true;
      record("apply", "passed", plan.concurrent
        ? "Applied statement by statement (concurrent index), then recorded in the ledger."
        : "Applied in one transaction with the ledger row.");
    }

    stage = "verify";
    const verification = await verifyRelease(url, root, legacy, releaseBefore);
    if (verification.problems.length > 0) {
      record("verify", "failed", verification.problems.join(" "));
      return finish(previous
        ? "Already applied, and release no longer passes verification."
        : "Applied, and post-deploy verification failed. Run the rollback SQL.");
    }
    record("verify", "passed", verification.detail);
    result.deployed = true;
    return finish(previous
      ? "Already on release. Verification passed again."
      : "Expand is on release. The release app's queries and both services still work.");
  } catch (error) {
    result.retryable = true;
    record(stage, "failed", error instanceof Error ? error.message : String(error));
    return finish(`The ${stage} stage could not finish. Nothing was applied after this point.`);
  } finally {
    if (lockClient) {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [RELEASE_LOCK_KEY]).catch(() => {});
      await lockClient.end().catch(() => {});
    }
  }
}

export type Rehearsal = { problems: string[]; detail: string };

// Applies the migration to a shadow database, checks the expand rules on the
// resulting schema, runs the release app's queries, then applies the rollback
// and checks that it restores the starting schema.
export async function rehearse(
  shadow: pg.Client,
  plan: Pick<Classification, "executable" | "concurrent" | "rollbackSql">,
  legacy: Legacy,
): Promise<Rehearsal> {
  const before = await snapshotSchema(shadow);
  try {
    await runStatements(shadow, plan.executable, { transactional: !plan.concurrent });
  } catch (error) {
    const failure = error as StatementError;
    return { problems: [`Statement ${failure.statementIndex ?? "?"} failed on the shadow: ${failure.message}`], detail: "" };
  }
  const after = await snapshotSchema(shadow);
  const problems = expandViolations(before, after, legacy.contract);

  const compat = await runCompatChecks(shadow, legacy.checks);
  problems.push(...compat.map((line) => `Release app query broke: ${line}.`));

  const rollbackConcurrent = plan.rollbackSql.some((sql) => /\bCONCURRENTLY\b/i.test(sql));
  try {
    await runStatements(shadow, plan.rollbackSql, { transactional: !rollbackConcurrent });
    // Validating a constraint cannot be undone, and does not need to be.
    const restored = diffSchemas(before, await snapshotSchema(shadow), { ignoreValidation: true });
    if (restored.length > 0) problems.push(`Rollback does not restore the schema: ${restored.slice(0, 4).join("; ")}.`);
  } catch (error) {
    problems.push(`Rollback failed on the shadow: ${error instanceof Error ? error.message : String(error)}.`);
  }

  return {
    problems,
    detail: `Applied on a shadow copy, ${legacy.checks.length} release app queries passed, and the rollback restored the schema.`,
  };
}

// A throwaway database built from the baseline plus every ledger migration.
export async function withShadow<T>(
  url: string,
  root: string,
  ledger: LedgerEntry[],
  fn: (shadow: pg.Client) => Promise<T>,
): Promise<T> {
  const shadowUrl = withDatabase(url, `${databaseName(url)}_shadow_${process.pid}_${Date.now()}`);
  await recreateFromBaseline(shadowUrl, root);
  try {
    return await withClient(shadowUrl, async (shadow) => {
      for (const entry of ledger) {
        const statements = (await parseStatements(entry.sql)).map((s) => s.sql);
        const concurrent = statements.some((s) => /\bCONCURRENTLY\b/i.test(s));
        await runStatements(shadow, statements, { transactional: !concurrent });
      }
      return fn(shadow);
    });
  } finally {
    await dropDatabase(shadowUrl).catch(() => {});
  }
}

async function verifyRelease(
  url: string,
  root: string,
  legacy: Legacy,
  before: Snapshot | undefined,
): Promise<{ problems: string[]; detail: string }> {
  const problems: string[] = [];
  await withClient(url, async (client) => {
    const after = await snapshotSchema(client);
    problems.push(...expandViolations(before ?? after, after, legacy.contract));
    const compat = await runCompatChecks(client, legacy.checks);
    problems.push(...compat.map((line) => `Release app query broke: ${line}.`));
  });
  const boot = await bootServices(root, url);
  if (!boot.ok) problems.push(`Boot failed: ${boot.detail}`);
  return { problems, detail: `Schema check and ${legacy.checks.length} release app queries passed. ${boot.detail}.` };
}

export type ReleaseStatus = {
  database: string;
  ledger: Array<{ id: string; sha256: string; appliedAt: string; fileMatches: boolean | null }>;
  fixtures: Array<{ name: string; state: "applied" | "pending" | "changed-after-apply" }>;
  drift: string[];
};

export async function releaseStatus(options: { appRoot?: string; url?: string; checkDrift?: boolean } = {}): Promise<ReleaseStatus> {
  const root = options.appRoot ?? defaultAppRoot();
  const url = options.url ?? releaseUrl();
  await ensureReleaseDatabase(url, root);
  const ledger = await withClient(url, readLedger);
  const files = new Map(listFixtures(root).map((name) => [name, sha256(readFixture(name, root).sql)]));

  let drift: string[] = [];
  if (options.checkDrift !== false) {
    drift = await withShadow(url, root, ledger, async (shadow) =>
      diffSchemas(await snapshotSchema(shadow), await withClient(url, snapshotSchema)));
  }

  return {
    database: databaseName(url),
    ledger: ledger.map((entry) => ({
      id: entry.id,
      sha256: entry.sha256,
      appliedAt: entry.appliedAt,
      fileMatches: files.has(entry.id) ? files.get(entry.id) === entry.sha256 : null,
    })),
    fixtures: [...files].map(([name, digest]) => {
      const entry = ledger.find((e) => e.id === name);
      const state = !entry ? "pending" : entry.sha256 === digest ? "applied" : "changed-after-apply";
      return { name, state };
    }),
    drift,
  };
}
