import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";

const schema = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");

// Use only newly created databases on the local demo server, never billing.
async function setup(t, service, mode) {
  const name = `invoice_test_${randomUUID().replaceAll("-", "")}`;
  const server = "postgres://release:release@127.0.0.1:54329";
  const admin = new pg.Client({ connectionString: `${server}/postgres` });
  const url = `${server}/${name}`;
  const db = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const env = { DATABASE_URL: url, PORT: "0" };
  if (mode) env.INVOICE_MODE = mode;
  const child = fork(new URL(`../services/${service}/server.mjs`, import.meta.url), {
    env, execArgv: [], stdio: "ignore",
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
    await db.end();
    try {
      await admin.query(`DROP DATABASE ${name}`);
    } finally {
      await admin.end();
    }
  });
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
  await db.connect();
  await db.query(schema);
  if (mode) await db.query("ALTER TABLE invoices ADD COLUMN amount_cents bigint");

  async function request(method, path = "", body, status = 200) {
    const res = await fetch(`http://127.0.0.1:${port}/invoices${path}`, {
      method, body: JSON.stringify(body), headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    if (method === "GET") {
      assert.equal(res.headers.get("x-invoice-source"), mode === "cents" ? "cents" : "dollars");
    }
    return data;
  }
  return { db, request };
}

const invoice = { id: "inv 1", customer_name: "Test", amount_dollars: "-9999999999.99", tax_exempt: true };

for (const service of ["billing", "invoicing"]) {
  test(`${service}: default mode works before expansion`, async (t) => {
    const { request } = await setup(t, service);
    await request("POST", "", invoice, 201);
    assert.deepEqual(await request("GET"), [invoice]);
    await request("PATCH", "/inv%201", { amount_dollars: "42.1" });
    assert.deepEqual(await request("GET"), [{ ...invoice, amount_dollars: "42.10" }]);
    await request("PATCH", "/missing", { amount_dollars: "1.23" }, 404);
  });

  for (const mode of ["legacy", "dual", "cents"]) {
    test(`${service}: ${mode} writes and reads after expansion`, async (t) => {
      const { db, request } = await setup(t, service, mode);
      async function check(dollars, cents) {
        const { rows } = await db.query("SELECT amount_dollars, amount_cents FROM invoices");
        assert.deepEqual(rows, [{ amount_dollars: dollars, amount_cents: mode === "legacy" ? null : cents }]);
        assert.deepEqual(await request("GET"), [{ ...invoice, amount_dollars: dollars }]);
      }
      await request("POST", "", invoice, 201);
      await check(invoice.amount_dollars, "-999999999999");
      for (const [input, dollars, cents] of [
        ["0", "0.00", "0"],
        ["-0.005", "-0.01", "-1"],
        ["9999999999.99", "9999999999.99", "999999999999"],
      ]) {
        await request("PATCH", "/inv%201", { amount_dollars: input });
        await check(dollars, cents);
      }
      for (const invalid of [1.1, null, "NaN", "10000000000.00", "1e2"]) {
        await request("PATCH", "/inv%201", { amount_dollars: invalid }, 400);
      }
      await check("9999999999.99", "999999999999");

      // Deliberate divergence proves the read source independently of its header.
      await db.query("UPDATE invoices SET amount_cents = 1200");
      assert.deepEqual(await request("GET"), [
        { ...invoice, amount_dollars: mode === "cents" ? "12.00" : "9999999999.99" },
      ]);
      await request("POST", "", { ...invoice, id: "exponent", amount_dollars: " 1e2 " }, 201);
      assert.equal((await request("GET")).find(row => row.id === "exponent").amount_dollars, "100.00");
      for (const value of [" NaN ", "Infinity", "not money", {}, null]) {
        await request("POST", "", { ...invoice, id: "invalid", amount_dollars: value }, 400);
      }
      if (mode === "cents") {
        await db.query("UPDATE invoices SET amount_cents = NULL");
        await request("GET", "", undefined, 500);
      }
      await request("POST", "", { ...invoice, id: "legacy-client", amount_dollars: 12.5 }, 201);
      const result = await db.query("SELECT amount_dollars FROM invoices WHERE id='legacy-client'");
      assert.equal(result.rows[0].amount_dollars, "12.50");
    });
  }
}
