import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import type pg from "pg";
import { appRoot, fixturesRoot, loadLegacy, type Legacy } from "../bot/lib/app-root.js";
import { connect, ensureServer, releaseUrl, withClient, withDatabase } from "../bot/lib/db.js";
import { readLedger, resetRelease } from "../bot/lib/ledger.js";
import { rehearse, runReleaseGate, withShadow, type GateResult } from "../bot/lib/pipeline.js";

// Runs against its own database on the release server, never against billing.
const url = withDatabase(releaseUrl(), "billing_gate_test");
const source = appRoot();
let root = "";
let legacy: Legacy;
let available = true;

before(async () => {
  try {
    await ensureServer(url, source);
  } catch {
    available = false;
    return;
  }
  root = mkdtempSync(path.join(os.tmpdir(), "gate-app-"));
  cpSync(source, root, { recursive: true, filter: (p) => !p.includes("node_modules") && !p.includes(".release-pg") });
  symlinkSync(path.join(source, "node_modules"), path.join(root, "node_modules"));
  legacy = await loadLegacy(root);
});

after(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

beforeEach(async () => {
  if (available) await resetRelease(url, root);
});

const gate = (fixture: string, extra: Partial<Parameters<typeof runReleaseGate>[0]> = {}) =>
  runReleaseGate({ fixture, appRoot: root, url, ...extra });

const stage = (result: GateResult, name: string) => result.stages.find((s) => s.name === name);

const columns = (table: string) =>
  withClient(url, async (c) =>
    (await c.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name", [table],
    )).rows.map((r) => r.column_name));

describe("release gate against Postgres", () => {
  test("deploys an expand with every stage passing, and records it", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const result = await gate("expand-amount-cents");
    assert.equal(result.deployed, true, result.reason);
    assert.deepEqual(result.stages.map((s) => s.status), Array(9).fill("passed"));
    assert.ok((await columns("invoices")).includes("amount_cents"));
    const ledger = await withClient(url, readLedger);
    assert.deepEqual(ledger.map((e) => [e.id, e.sha256]), [["expand-amount-cents", result.sha256]]);
    assert.deepEqual(result.rollbackSql, ["ALTER TABLE invoices DROP COLUMN IF EXISTS amount_cents"]);
  });

  test("a retry is a no-op that verifies again", async (t) => {
    if (!available) return t.skip("release database unreachable");
    await gate("expand-amount-cents");
    const again = await gate("expand-amount-cents");
    assert.equal(again.deployed, true);
    assert.equal(again.alreadyApplied, true);
    assert.equal(stage(again, "apply")?.status, "skipped");
    assert.equal(stage(again, "verify")?.status, "passed");
  });

  test("a refused migration never reaches the database", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const result = await gate("contract-drop-dollars");
    assert.equal(result.deployed, false);
    assert.equal(stage(result, "classify")?.status, "failed");
    assert.equal(stage(result, "lock")?.status, "skipped");
    assert.ok((await columns("invoices")).includes("amount_dollars"));
  });

  test("prod is refused even for an expand", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const result = await gate("expand-amount-cents", { environment: "prod" });
    assert.equal(result.deployed, false);
    assert.equal(stage(result, "target")?.status, "failed");
  });

  test("a migration edited after it was applied is refused", async (t) => {
    if (!available) return t.skip("release database unreachable");
    await gate("expand-amount-cents");
    const customPrs = path.join(root, "prs");
    const hadPrs = existsSync(customPrs);
    const target = path.join(customPrs, "expand-amount-cents", "migration.sql");
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "ALTER TABLE invoices ADD COLUMN amount_cents bigint;\n");
    try {
      const result = await gate("expand-amount-cents");
      assert.equal(result.deployed, false);
      assert.equal(stage(result, "ledger")?.status, "failed");
      assert.match(result.reason, /changed after it was applied/);
    } finally {
      if (hadPrs) {
        cpSync(path.join(fixturesRoot(), "expand-amount-cents", "migration.sql"), target);
      } else {
        rmSync(customPrs, { recursive: true, force: true });
      }
    }
  });

  test("a hand change on release is caught as drift", async (t) => {
    if (!available) return t.skip("release database unreachable");
    await withClient(url, (c) => c.query("ALTER TABLE invoices ADD COLUMN hotfix text"));
    const result = await gate("expand-amount-cents");
    assert.equal(result.deployed, false);
    assert.equal(stage(result, "drift")?.status, "failed");
    assert.match(stage(result, "drift")!.detail, /unexpected: column invoices\.hotfix/);
    assert.ok(!(await columns("invoices")).includes("amount_cents"));
  });

  test("a busy table times out and rolls back the whole migration", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const holder = await connect(url);
    process.env.RELEASE_LOCK_TIMEOUT_MS = "300";
    try {
      await holder.query("BEGIN");
      await holder.query("UPDATE invoices SET tax_exempt = tax_exempt WHERE id = 'inv-1001'");
      const result = await gate("expand-currency-and-status");
      assert.equal(result.deployed, false);
      assert.equal(result.retryable, true);
      assert.equal(stage(result, "apply")?.status, "failed");
      const type = await withClient(url, (c) => c.query("SELECT 1 FROM pg_type WHERE typname = 'invoice_status'"));
      assert.equal(type.rowCount, 0, "CREATE TYPE ran before the blocked ALTER and must be rolled back");
      assert.deepEqual(await withClient(url, readLedger), []);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
      delete process.env.RELEASE_LOCK_TIMEOUT_MS;
    }
    const retry = await gate("expand-currency-and-status");
    assert.equal(retry.deployed, true, retry.reason);
  });

  test("a second deploy waits its turn", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const other = await connect(url);
    try {
      await other.query("SELECT pg_advisory_lock(727274001)");
      const result = await gate("expand-amount-cents");
      assert.equal(result.deployed, false);
      assert.equal(result.retryable, true);
      assert.equal(stage(result, "lock")?.status, "failed");
    } finally {
      await other.end();
    }
  });

  test("a concurrent index is built outside a transaction and verified valid", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const result = await gate("expand-customer-index-concurrently");
    assert.equal(result.deployed, true, result.reason);
    const index = await withClient(url, (c) =>
      c.query<{ valid: boolean }>(
        "SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = 'invoices_customer_name_idx'::regclass"));
    assert.equal(index.rows[0]?.valid, true);
  });

  test("a migration that depends on another fails rehearsal, not release", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const result = await gate("expand-cents-check-not-valid");
    assert.equal(result.deployed, false);
    assert.equal(stage(result, "rehearse")?.status, "failed");
    assert.match(stage(result, "rehearse")!.detail, /amount_cents.*does not exist/);
  });
});

// These bypass the classifier and hand SQL straight to the rehearsal, to show
// the database checks stand on their own if a classifier rule is ever wrong.
describe("rehearsal catches what a classifier miss would let through", () => {
  const shadowRehearse = (statements: string[]) =>
    withShadow(url, root, [], (shadow: pg.Client) =>
      rehearse(shadow, { executable: statements, concurrent: false, rollbackSql: [] }, legacy));

  test("a drop hidden in a DO block", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const { problems } = await shadowRehearse([
      "DO $$ BEGIN EXECUTE 'ALTER TABLE invoices DROP COLUMN amount_' || 'dollars CASCADE'; END $$",
    ]);
    assert.ok(problems.some((p) => p.includes("Column invoices.amount_dollars was removed")), problems.join("\n"));
    assert.ok(problems.some((p) => p.startsWith("Release app query broke")));
  });

  test("a volatile default that rewrites the table", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const { problems } = await shadowRehearse([
      "ALTER TABLE invoices ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid()",
    ]);
    assert.ok(problems.some((p) => p.includes("Table invoices was rewritten")), problems.join("\n"));
  });

  test("a constraint that rejects the release app's credit notes", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const { problems } = await shadowRehearse([
      "ALTER TABLE invoices ADD CONSTRAINT nonneg CHECK (amount_dollars >= 0) NOT VALID",
    ]);
    assert.ok(problems.some((p) => p.includes("insert credit note")), problems.join("\n"));
  });

  test("a rollback that does not undo the change", async (t) => {
    if (!available) return t.skip("release database unreachable");
    const { problems } = await shadowRehearse(["ALTER TABLE invoices ADD COLUMN memo text"]);
    assert.ok(problems.some((p) => p.startsWith("Rollback does not restore the schema")), problems.join("\n"));
  });
});
