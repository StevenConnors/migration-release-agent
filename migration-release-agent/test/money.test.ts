import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { appRoot } from "../bot/lib/app-root.js";
import { dropDatabase, ensureServer, recreateFromBaseline, releaseUrl, withClient, withDatabase } from "../bot/lib/db.js";
import { backfillBatch, demonstrateDefects, parity, seedEdgeCases } from "../bot/lib/money.js";

const url = withDatabase(releaseUrl(), `money_test_${randomUUID()}`);
const expected = {
  "inv-1001": "120.50",
  "inv-1002": "0.00",
  "inv-1003": "88.25",
  credit: "-15.00",
  large: "25000000.00",
  penny: "0.01",
  min: "-9999999999.99",
  max: "9999999999.99",
};
const clean = { rows: 8, missing: 0, mismatches: 0, unexpected: 0, examples: [] };

before(() => ensureServer(url, appRoot()));
beforeEach(() => recreateFromBaseline(url, appRoot()));
after(() => dropDatabase(url));

async function expand(client: pg.Client) {
  await seedEdgeCases(client);
  await client.query("ALTER TABLE invoices ADD COLUMN amount_cents bigint");
}

test("both defects reproduce independently without changing the baseline", () =>
  withClient(url, async (client) => {
    const { credit, overflow } = await demonstrateDefects(client);
    assert.match(credit, /NOT VALID.*-15\.00.*-1500.*23514/);
    assert.match(overflow, /25000000\.00.*2500000000.*22003/);
    assert.equal((await client.query("SELECT id FROM invoices")).rowCount, 3);
    await expand(client); // neither probe left its column behind
    await assert.rejects(demonstrateDefects(client), { code: "42701" }); // not proof of either defect
    assert.equal(await backfillBatch(client, 8), 8);
    assert.deepEqual(await parity(client, expected), clean);
  }));

test("bounded ordered batches roll back with the caller and retries leave stale non-null cents visible", () =>
  withClient(url, async (client) => {
    await expand(client);
    for (const limit of [0, -1, 1.5, NaN, Infinity]) {
      await assert.rejects(backfillBatch(client, limit), RangeError);
    }
    await client.query("BEGIN");
    assert.equal(await backfillBatch(client, 2), 2);
    const first = await client.query("SELECT id FROM invoices WHERE amount_cents IS NOT NULL ORDER BY id");
    assert.deepEqual(first.rows, [{ id: "credit" }, { id: "inv-1001" }]);
    await client.query("ROLLBACK");
    for (const count of [3, 3, 2, 0, 0]) assert.equal(await backfillBatch(client, 3), count);
    assert.deepEqual(await parity(client, expected), clean);

    await client.query("UPDATE invoices SET amount_cents = 1500 WHERE id = 'credit'");
    assert.equal(await backfillBatch(client, 3), 0);
    const report = await parity(client, expected);
    assert.equal(report.mismatches, 1);
    assert.match(report.examples[0], /credit.*-1500.*1500/);
  }));

test("a concurrent writer keeps its lock and the retry uses its committed dollars", () =>
  withClient(url, async (writer) => {
    await expand(writer);
    await withClient(url, async (worker) => {
      await worker.query("SET lock_timeout = '1s'");
      await writer.query("BEGIN");
      await writer.query("UPDATE invoices SET amount_dollars = -1.01 WHERE id = 'credit'");
      await writer.query("UPDATE invoices SET amount_dollars = 2.50, amount_cents = 250 WHERE id = 'penny'");
      assert.equal(await backfillBatch(worker, 8), 6);
      assert.equal(await backfillBatch(worker, 8), 0);
      await writer.query("COMMIT");
      assert.equal(await backfillBatch(worker, 8), 1);
      assert.deepEqual(await parity(worker, { ...expected, credit: "-1.01", penny: "2.50" }), clean);
    });
  }));

test("parity counts each bad ID once even when both columns agree on the wrong value", () =>
  withClient(url, async (client) => {
    await expand(client);
    await backfillBatch(client, 8);
    await client.query(`
      DELETE FROM invoices WHERE id = 'large';
      INSERT INTO invoices (id, customer_name, amount_dollars) VALUES ('extra', 'Unexpected', 0);
      UPDATE invoices SET amount_cents = NULL WHERE id = 'penny';
      UPDATE invoices SET amount_dollars = 15, amount_cents = 1500 WHERE id = 'credit';
      UPDATE invoices SET amount_dollars = 0 WHERE id = 'max';
    `);
    const { examples, ...counts } = await parity(client, expected);
    assert.deepEqual(counts, { rows: 8, missing: 1, mismatches: 3, unexpected: 1 });
    assert.match(examples.join("\n"), /large: missing/);
    assert.match(examples.join("\n"), /extra: unexpected/);
    assert.match(examples.join("\n"), /penny:.*NULL/);
    assert.match(examples.join("\n"), /credit:.*-15\.00.*1500/);
    assert.match(examples.join("\n"), /max:.*9999999999\.99.*0\.00/);
  }));

test("NaN and invalid references fail closed without rounding or floating-point coercion", () =>
  withClient(url, async (client) => {
    await expand(client);
    await client.query("UPDATE invoices SET amount_dollars = 'NaN' WHERE id = 'penny'");
    await assert.rejects(backfillBatch(client, 8), /NaN/);
    await client.query("UPDATE invoices SET amount_cents = 1 WHERE id = 'penny'");
    assert.equal(await backfillBatch(client, 8), 7);
    assert.equal((await parity(client, expected)).mismatches, 1);
    const report = await parity(client, { ...expected, penny: "NaN", max: "9999999999.99000001", large: "Infinity" });
    assert.equal(report.mismatches, 3);
    assert.match(report.examples.join("\n"), /penny:.*NaN/);
  }));
