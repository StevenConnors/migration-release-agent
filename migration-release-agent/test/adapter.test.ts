import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import pg from "pg";
import { adapterDir, appRoot } from "../bot/lib/app-root.js";
import { ensureServer, releaseUrl, withDatabase } from "../bot/lib/db.js";
import { withService } from "../bot/lib/traffic.js";

async function setup(t: test.TestContext, service: "billing" | "invoicing", mode: "dual" | "cents") {
  const baseUrl = releaseUrl();
  await ensureServer(baseUrl, appRoot());
  const name = `adapter_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: withDatabase(baseUrl, "postgres") });
  const url = withDatabase(baseUrl, name);
  const db = new pg.Client({ connectionString: url });
  const schema = await readFile(path.join(appRoot(), "db", "schema.sql"), "utf8");
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } catch (error) {
    await admin.end();
    throw error;
  }

  const adapter = adapterDir("invoice-cents");
  const child = fork(path.join(adapter, "server.mjs"), {
    cwd: adapter,
    env: { DATABASE_URL: url, INVOICE_MODE: mode, SERVICE_NAME: service, PORT: "0" },
    execArgv: [],
    stdio: "ignore",
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill("SIGTERM");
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
  await db.query("ALTER TABLE invoices ADD COLUMN amount_cents bigint");

  async function request(method: string, route = "", body?: unknown, status = 200) {
    const res = await fetch(`http://127.0.0.1:${port}/invoices${route}`, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? {} : { "content-type": "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    if (method === "GET") {
      assert.equal(res.headers.get("x-invoice-source"), mode === "cents" ? "cents" : "dollars");
    }
    return data;
  }
  return { db, port, request };
}

const invoice = { id: "inv 1", customer_name: "Test", amount_dollars: "-9999999999.99", tax_exempt: true };

for (const service of ["billing", "invoicing"] as const) {
  for (const mode of ["dual", "cents"] as const) {
    test(`${service}: ${mode} adapter writes both columns and reads from ${mode === "cents" ? "cents" : "dollars"}`, async (t) => {
      const { db, port, request } = await setup(t, service, mode);
      const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { service, ok: true });

      async function check(dollars: string, cents: string) {
        const { rows } = await db.query("SELECT amount_dollars, amount_cents FROM invoices WHERE id = 'inv 1'");
        assert.deepEqual(rows, [{ amount_dollars: dollars, amount_cents: cents }]);
        const list = (await request("GET")) as Array<{ id: string; amount_dollars: string }>;
        assert.equal(list.find((row) => row.id === "inv 1")?.amount_dollars, dollars);
      }

      await request("POST", "", invoice, 201);
      await check(invoice.amount_dollars, "-999999999999");

      for (const [input, dollars, cents] of [
        ["0", "0.00", "0"],
        ["-0.005", "-0.01", "-1"],
        ["-15.00", "-15.00", "-1500"],
        ["25000000.00", "25000000.00", "2500000000"],
        ["9999999999.99", "9999999999.99", "999999999999"],
      ]) {
        await request("PATCH", "/inv%201", { amount_dollars: input });
        await check(dollars, cents);
      }

      await request("PATCH", "/missing", { amount_dollars: "1.23" }, 404);

      for (const invalid of [1.1, null, "NaN", "10000000000.00", "1e2"]) {
        await request("PATCH", "/inv%201", { amount_dollars: invalid }, 400);
      }
      await check("9999999999.99", "999999999999");

      // Deliberate divergence proves the read source independently of its header.
      await db.query("UPDATE invoices SET amount_cents = 1200 WHERE id = 'inv 1'");
      assert.deepEqual(await request("GET"), [
        { ...invoice, amount_dollars: mode === "cents" ? "12.00" : "9999999999.99" },
      ]);

      await request("POST", "", { ...invoice, id: "credit", amount_dollars: "-15.00" }, 201);
      await request("POST", "", { ...invoice, id: "large", amount_dollars: "25000000.00" }, 201);
      await request("POST", "", { ...invoice, id: "exponent", amount_dollars: " 1e2 " }, 201);
      await request("POST", "", { ...invoice, id: "legacy-client", amount_dollars: 12.5 }, 201);

      const list = (await request("GET")) as Array<{ id: string; amount_dollars: string }>;
      assert.equal(list.find((row) => row.id === "credit")?.amount_dollars, "-15.00");
      assert.equal(list.find((row) => row.id === "large")?.amount_dollars, "25000000.00");
      assert.equal(list.find((row) => row.id === "exponent")?.amount_dollars, "100.00");
      assert.equal(list.find((row) => row.id === "legacy-client")?.amount_dollars, "12.50");

      const { rows: stored } = await db.query(
        "SELECT id, amount_dollars, amount_cents FROM invoices WHERE id IN ('credit', 'large', 'exponent', 'legacy-client') ORDER BY id",
      );
      assert.deepEqual(stored, [
        { id: "credit", amount_dollars: "-15.00", amount_cents: "-1500" },
        { id: "exponent", amount_dollars: "100.00", amount_cents: "10000" },
        { id: "large", amount_dollars: "25000000.00", amount_cents: "2500000000" },
        { id: "legacy-client", amount_dollars: "12.50", amount_cents: "1250" },
      ]);

      for (const value of [" NaN ", "Infinity", "not money", {}, null]) {
        await request("POST", "", { ...invoice, id: "invalid", amount_dollars: value }, 400);
      }

      if (mode === "cents") {
        await db.query("UPDATE invoices SET amount_cents = NULL WHERE id = 'inv 1'");
        await request("GET", "", undefined, 500);
      }
    });
  }
}

test("withService spawns the target app for legacy and the reviewed adapter for dual/cents", async (t) => {
  const baseUrl = releaseUrl();
  await ensureServer(baseUrl, appRoot());
  const name = `adapter_modes_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: withDatabase(baseUrl, "postgres") });
  const url = withDatabase(baseUrl, name);
  const db = new pg.Client({ connectionString: url });
  const schema = await readFile(path.join(appRoot(), "db", "schema.sql"), "utf8");
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  t.after(async () => {
    await db.end();
    try {
      await admin.query(`DROP DATABASE ${name}`);
    } finally {
      await admin.end();
    }
  });
  await db.connect();
  await db.query(schema);
  await db.query("ALTER TABLE invoices ADD COLUMN amount_cents bigint");

  await withService(url, "billing", "legacy", async (base) => {
    const res = await fetch(`${base}/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "leg-1", customer_name: "Legacy", amount_dollars: "-15.00" }),
    });
    assert.equal(res.status, 201);
  });
  const afterLegacy = await db.query("SELECT amount_dollars, amount_cents FROM invoices WHERE id = 'leg-1'");
  assert.deepEqual(afterLegacy.rows, [{ amount_dollars: "-15.00", amount_cents: null }]);

  await withService(url, "invoicing", "dual", async (base) => {
    const res = await fetch(`${base}/invoices`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "dual-1", customer_name: "Dual", amount_dollars: "25000000.00" }),
    });
    assert.equal(res.status, 201);
  });
  const afterDual = await db.query("SELECT amount_dollars, amount_cents FROM invoices WHERE id = 'dual-1'");
  assert.deepEqual(afterDual.rows, [{ amount_dollars: "25000000.00", amount_cents: "2500000000" }]);
});
