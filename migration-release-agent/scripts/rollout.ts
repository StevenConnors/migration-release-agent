import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type pg from "pg";
import { appRoot, loadLegacy } from "../bot/lib/app-root.js";
import { classifyMigration, sha256 } from "../bot/lib/classify.js";
import { DEFAULT_RELEASE_URL, ensureServer, runStatements, withClient, withDatabase } from "../bot/lib/db.js";
import { readLedger, recordMigration } from "../bot/lib/ledger.js";
import { backfillBatch, demonstrateDefects, parity, seedEdgeCases } from "../bot/lib/money.js";
import { rehearse, withShadow } from "../bot/lib/pipeline.js";
import { schemaLines, snapshotSchema } from "../bot/lib/schema.js";
import {
  createTrafficLedger, isTraffic, startTraffic, withService, type Modes, type TrafficStats,
} from "../bot/lib/traffic.js";
import type { Candidate } from "./candidate.js";

export const actions = {
  incoming: ["investigate"],
  reviewed: ["approve"],
  paused: ["resume"],
  ready: ["fault", "cutover"],
  canary: ["cutover"],
  blocked: ["repair"],
  switched: ["revert"],
  reverted: [],
} as const;
type Stage = keyof typeof actions;
type Action = (typeof actions)[Stage][number];
type Report = Awaited<ReturnType<typeof parity>>;
type State = {
  stage: Stage;
  expected: Record<string, string>;
  batches: number;
  schema: string;
  report?: Report;
  probes?: Awaited<ReturnType<typeof demonstrateDefects>>;
  checks: string[];
  traffic?: TrafficStats;
};
type Entry = { seq: number; hash: string; action: string; state: State };
type Reader = "dual" | "cents";

// Older runs recorded the pending POST as a ready event. Recover those
// checkpoints with the same restricted transitions as a new canary.
function currentEntry(entry: Entry) {
  if (entry.action === "canary") entry.state.stage = "canary";
  return entry;
}

export function mockUrl(id: string) {
  if (!/^mig_[0-9a-f]{16}$/.test(id)) throw new Error("Invalid demo run ID.");
  return withDatabase(DEFAULT_RELEASE_URL, id);
}
const fingerprint = async (c: pg.Client) => sha256(JSON.stringify(schemaLines(await snapshotSchema(c))));

// Service processes model the deployed fleet. A retried action never rolls
// writers back: once the expansion commits, every new process dual-writes.
function fleetModes(stage: Stage, event: string): Modes {
  if (stage === "incoming" || (stage === "reviewed" && event !== "expand")) return { billing: "legacy", invoicing: "legacy" };
  if (stage === "canary" || stage === "switched") return { billing: "cents", invoicing: "cents" };
  return { billing: "dual", invoicing: "dual" };
}
const SOAK = 8;

export async function startRun(input: Candidate) {
  const id = `mig_${randomBytes(8).toString("hex")}`;
  await ensureServer(DEFAULT_RELEASE_URL, appRoot());
  // Never reset billing or reuse an existing database, even on a name collision.
  await withClient(withDatabase(DEFAULT_RELEASE_URL, "postgres"), c => c.query(`CREATE DATABASE ${id}`));
  await withClient(mockUrl(id), async c => {
    for (const file of ["db/schema.sql", "fixtures/seed.sql"]) {
      await c.query(readFileSync(path.join(appRoot(), file), "utf8"));
    }
    await seedEdgeCases(c);
    await readLedger(c);
    await c.query(`CREATE TABLE migration_events (
      seq int PRIMARY KEY, hash text NOT NULL, action text NOT NULL,
      state jsonb NOT NULL, recorded_at timestamptz DEFAULT now())`);
    await createTrafficLedger(c);
    const { rows } = await c.query("SELECT id, amount_dollars FROM invoices");
    const expected = Object.fromEntries(rows.map(r => [r.id, r.amount_dollars]));
    await c.query("INSERT INTO migration_events VALUES (0,$1,'start',$2)", [
      input.hash, { stage: "incoming", expected, batches: 0, checks: [], schema: await fingerprint(c) },
    ]);
  });
  return id;
}

export async function status(id: string, input: Candidate) {
  return withClient(mockUrl(id), async c => {
    const history = (await c.query<Entry>("SELECT * FROM migration_events ORDER BY seq")).rows;
    const current = currentEntry(history.at(-1)!);
    assert.equal(current.hash, input.hash, "Candidate changed. Start a new review.");
    const invoices = (await c.query(`
      SELECT id, amount_dollars, to_jsonb(i)->>'amount_cents' AS amount_cents
      FROM invoices i ORDER BY id`)).rows;
    return { id, input, current, history, invoices };
  });
}

async function write(base: string, id: string, amount: string, update = false) {
  const response = await fetch(`${base}/invoices${update ? `/${id}` : ""}`, {
    method: update ? "PATCH" : "POST", signal: AbortSignal.timeout(4000),
    body: JSON.stringify({ id, customer_name: "Release test", amount_dollars: amount }),
  });
  assert.equal(response.status, update ? 200 : 201, await response.text());
}

// Compare actual HTTP bodies, not just health endpoints or a flag value.
async function readers(url: string, expected: State["expected"], billing: Reader, invoicing: Reader) {
  const responses = await Promise.all((["billing", "invoicing"] as const).map((service, index) => {
    const mode = index === 0 ? billing : invoicing;
    return withService(url, service, mode, async base => {
      const res = await fetch(`${base}/invoices`, { signal: AbortSignal.timeout(4000) });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-invoice-source"), mode === "dual" ? "dollars" : "cents");
      const rows = await res.json() as { id: string; amount_dollars: string }[];
      assert.deepEqual(Object.fromEntries(rows.map(r => [r.id, r.amount_dollars])), expected);
      return rows;
    });
  }));
  assert.deepEqual(responses[0], responses[1]);
}

const clean = (r: Report) => r.missing + r.mismatches + r.unexpected === 0;

// A fresh database connection per action makes pause/resume independent of
// browser or Node process lifetime. Each checkpoint commits with its batch.
export async function advance(id: string, input: Candidate, seq: number, action: Action) {
  const url = mockUrl(id);
  let traffic: Awaited<ReturnType<typeof startTraffic>> | undefined;
  // Stop traffic before the connection, and with it the advisory lock, closes.
  const run = async (c: pg.Client) => {
    const lock = await c.query("SELECT pg_try_advisory_lock(727274001) AS ok");
    assert(lock.rows[0].ok, "Another operator is advancing this run.");
    await c.query("SET lock_timeout = '3s'; SET statement_timeout = '10s'");
    const last = (await c.query<Entry>("SELECT * FROM migration_events ORDER BY seq DESC LIMIT 1")).rows[0];
    const s = currentEntry(last).state;
    assert(last.seq === seq && last.hash === input.hash, "Stale approval or proposal. Refresh the run.");
    assert((actions[s.stage] as readonly string[]).includes(action), `Cannot ${action} from ${s.stage}`);
    assert.equal(await fingerprint(c), s.schema, "Schema drift detected.");
    s.checks = [];
    async function checkpoint(stage: Stage, event: string, checks: string[]) {
      s.stage = stage;
      s.checks = checks;
      s.traffic = traffic?.snapshot();
      s.schema = await fingerprint(c);
      await c.query("INSERT INTO migration_events VALUES ($1,$2,$3,$4)", [++seq, input.hash, event, s]);
    }
    const legacy = await loadLegacy();
    const plan = await classifyMigration(input.sql, legacy.contract);
    assert(plan.deployable && !plan.concurrent && plan.executable.length === 1);
    traffic = await startTraffic(url, c, {
      action, expected: s.expected, seed: `${id}:${seq}`, modes: fleetModes(s.stage, last.action),
    });
    if (action === "investigate") {
      const original = await classifyMigration(input.incomingSql, legacy.contract);
      assert(original.deployable, "The original should pass structural review.");
      await withShadow(url, appRoot(), [], async shadow => {
        await seedEdgeCases(shadow);
        s.probes = await demonstrateDefects(shadow);
        const proof = await rehearse(shadow, plan, legacy);
        assert.deepEqual(proof.problems, []);
        await runStatements(shadow, plan.executable, { transactional: true });
        await backfillBatch(shadow, 20);
        assert(clean(await parity(shadow, Object.fromEntries(Object.entries(s.expected).filter(([k]) => !isTraffic(k))))));
      });
      await traffic.soak(SOAK);
      assert.equal((await traffic.stop(c, s.expected)).mismatched, 0, "Traffic writes were lost or changed.");
      await checkpoint("reviewed", action, [
        "Original SQL passes structural review but fails two conversion probes.",
        "Candidate passed shadow migration, legacy writes, rollback and exact conversion of all 8 rows.",
      ]);
    } else if (action === "approve") {
      await traffic.soak(SOAK);
      if (!(await readLedger(c)).length) {
        await runStatements(c, plan.executable, {
          transactional: true,
          after: async tx => {
            await recordMigration(tx, "invoice-cents", plan.sha256, input.sql);
            await checkpoint("reviewed", "expand", ["Release approved. Expansion and ledger committed together."]);
          },
        });
      }
      assert.equal((await readLedger(c))[0]?.sha256, plan.sha256);
      await traffic.soak(SOAK);
      await traffic.deploy("billing", "dual");
      await traffic.soak(SOAK);
      // Simulate a rolling deployment. Retire the legacy process before
      // checkpointing; all later app processes must use a dual writer.
      await withService(url, "billing", "dual", async billing => {
        await withService(url, "invoicing", "legacy", async old => {
          await write(billing, "penny", "0.02", true);
          await write(old, "penny", "0.03", true);
          const row = (await c.query("SELECT amount_cents FROM invoices WHERE id='penny'")).rows[0];
          assert.equal(row.amount_cents, "2");
        });
        await traffic!.deploy("invoicing", "dual");
        await write(billing, "penny", "0.03", true);
      });
      s.expected.penny = "0.03";
      await traffic.soak(SOAK);
      await traffic.stop(c, s.expected);
      await readers(url, s.expected, "dual", "dual");
      await c.query("BEGIN");
      assert.equal(await backfillBatch(c, 3), 3);
      s.batches++;
      await checkpoint("paused", action, [
        "Mixed rollout exposed a stale 2¢ value. Drained the old writer and reconciled to 3¢.",
        "Billing and invoicing read dollars. Committed 3 historical rows and paused the worker.",
      ]);
      await c.query("COMMIT");
    } else if (action === "resume") {
      // Traffic lands on a half-backfilled table before and between batches.
      await traffic.soak(SOAK);
      // Idempotent across a process loss just after an acknowledged HTTP write.
      const exists = await c.query("SELECT amount_dollars FROM invoices WHERE id='during'");
      if (!exists.rowCount) {
        await withService(url, "invoicing", "dual", base => write(base, "during", "-7.25"));
      } else assert.equal(exists.rows[0].amount_dollars, "-7.25");
      s.expected.during = "-7.25";
      for (;;) {
        await c.query("BEGIN");
        const n = await backfillBatch(c, 3);
        if (n) {
          s.batches++;
          await checkpoint("paused", "batch", [`Committed ${n} more historical rows.`]);
        }
        await c.query("COMMIT");
        if (!n) break;
        await traffic.soak(2);
      }
      await traffic.stop(c, s.expected);
      s.report = await parity(c, s.expected);
      assert(clean(s.report), s.report.examples.join("; "));
      await readers(url, s.expected, "cents", "dual");
      await checkpoint("ready", action, [
        "Invoicing accepted a −$7.25 credit during the pause. Last batch changed 0 rows.",
        "Shadow comparison matched every ID and amount over both HTTP endpoints.",
      ]);
    } else if (action === "revert") {
      await traffic.deploy("billing", "dual");
      await traffic.soak(SOAK);
      await traffic.deploy("invoicing", "dual");
      await traffic.soak(SOAK);
      await traffic.stop(c, s.expected);
      await readers(url, s.expected, "dual", "dual");
      s.report = await parity(c, s.expected);
      assert(clean(s.report));
      await checkpoint("reverted", action, [
        "Both services returned to dollar reads. The post-switch invoice is intact.",
        "Keep dual writes. Retiring amount_dollars requires a separate reviewed migration.",
      ]);
    } else {
      await traffic.soak(SOAK);
      await c.query("BEGIN");
      if (action === "fault") {
        await c.query("UPDATE invoices SET amount_cents=amount_cents+1 WHERE id='credit'");
      } else if (action === "repair") {
        // Only undo the exact test fault. Never reconcile arbitrary business data.
        assert.equal((await c.query(`UPDATE invoices SET amount_cents=-1500
          WHERE id='credit' AND amount_cents=-1499 AND amount_dollars=-15`)).rowCount, 1);
      }
      // The POST runs in its own service transaction. Only accept its receipt
      // on retry if this run previously committed the canary/write intent.
      const retry = s.stage === "canary";
      const written = retry && (await c.query("SELECT 1 FROM invoices WHERE id='after'")).rowCount === 1;
      if (written) s.expected.after = "42.10";
      if (action !== "cutover") await traffic.stop(c, s.expected);
      s.report = await traffic.fence(c, s.expected, () => parity(c, s.expected));
      if (!clean(s.report)) {
        await traffic.stop(c, s.expected);
        await checkpoint("blocked", action, ["Cutover refused. Readers stay on dollars.", ...s.report.examples]);
      } else if (action === "cutover") {
        await traffic.deploy("billing", "cents");
        await traffic.soak(SOAK);
        await traffic.fence(c, s.expected, () => readers(url, s.expected, "cents", "dual"));
        await traffic.deploy("invoicing", "cents");
        await traffic.soak(SOAK);
        await traffic.fence(c, s.expected, () => readers(url, s.expected, "cents", "cents"));
        if (!written) {
          await checkpoint("canary", "canary", ["Cutover approved. Both readers matched; verifying a new invoice."]);
          await c.query("COMMIT");
          await withService(url, "billing", "cents", base => write(base, "after", "42.10"));
          await c.query("BEGIN");
        }
        s.expected.after = "42.10";
        await traffic.soak(SOAK);
        await traffic.stop(c, s.expected);
        await readers(url, s.expected, "cents", "cents");
        s.report = await parity(c, s.expected);
        assert(clean(s.report));
        await checkpoint("switched", action, [
          "Approved after fresh parity. Billing canary matched invoicing; both now read cents.",
          "Both HTTP responses include the new $42.10 invoice. Dollars are still written.",
        ]);
      } else {
        await checkpoint("ready", action, ["Only the injected cent was repaired. Fresh parity passed."]);
      }
      await c.query("COMMIT");
    }
  };
  await withClient(url, c => run(c).finally(() => traffic?.close()));
  return status(id, input);
}
