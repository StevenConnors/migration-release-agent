import assert from "node:assert/strict";
import { test } from "node:test";
import { dropDatabase, withClient } from "../bot/lib/db.js";
import { cents, parity } from "../bot/lib/money.js";
import { isTraffic, settleLedger, withService, type TrafficStats } from "../bot/lib/traffic.js";
import { candidate } from "../scripts/candidate.js";
import { advance, mockUrl, startRun, status } from "../scripts/rollout.js";

const journal = (url: string) => withClient(url, async c => (await c.query<{
  seq: number; service: string; kind: string; invoice: string; amount: string; status: string;
}>("SELECT seq, service, kind, invoice, amount, status FROM traffic_ledger ORDER BY seq")).rows);

test("the traffic ledger counts a write without a response only when the database shows its exact effect", async t => {
  const input = candidate();
  const id = await startRun(input);
  t.after(() => dropDatabase(mockUrl(id)));
  const { current } = await status(id, input);
  await withClient(mockUrl(id), async c => {
    await c.query("ALTER TABLE invoices ADD COLUMN amount_cents bigint");
    await c.query("UPDATE invoices SET amount_cents = amount_dollars * 100");
    const rows: [string, string, string | null][] = [
      ["tr-a", "25000000.00", "2500000000"], ["tr-b", "-14.99", "-1499"], ["tr-c", "10.00", "1000"],
      ["tr-d", "9999999999.99", "999999999999"], ["tr-f", "3.00", "300"], ["tr-g", "9.00", "900"], ["tr-h", "4.00", null],
    ];
    for (const [invoice, dollars, value] of rows) {
      await c.query("INSERT INTO invoices (id, customer_name, amount_dollars, tax_exempt, amount_cents) VALUES ($1, 'Traffic', $2, false, $3)", [invoice, dollars, value]);
    }
    const entries = [
      ["tr-a", "create", "25000000.00", "acked"],
      ["tr-b", "create", "-15.00", "acked"], ["tr-b", "update", "-14.99", "sent"], // committed, response lost
      ["tr-c", "create", "10.00", "acked"], ["tr-c", "update", "11.00", "sent"], // never applied
      ["tr-d", "create", "9999999999.99", "sent"], ["tr-e", "create", "5.00", "sent"],
      ["tr-f", "create", "1.00", "acked"], ["tr-f", "update", "2.00", "sent"], // row changed by someone else
      ["tr-g", "create", "7.00", "acked"], ["tr-g", "update", "8.00", "sent"], ["tr-g", "update", "9.00", "acked"],
      ["tr-h", "create", "4.00", "acked"],
    ];
    for (const [invoice, kind, amount, state] of entries) {
      await c.query("INSERT INTO traffic_ledger (service, kind, invoice, amount, status) VALUES ('billing', $1, $2, $3, $4)",
        [kind, invoice, amount, state]);
    }
    const settled = await settleLedger(c);
    assert.deepEqual(settled.ledger, {
      "tr-a": "25000000.00", "tr-b": "-14.99", "tr-c": "10.00", "tr-d": "9999999999.99",
      "tr-f": "1.00", "tr-g": "9.00", "tr-h": "4.00",
    });
    assert.deepEqual(settled.recovered, { verified: 2, absent: 2 });
    assert.deepEqual([settled.invoices, settled.verified, settled.pending, settled.mismatched], [7, 5, 1, 1]);
    assert.deepEqual((await c.query("SELECT status FROM traffic_ledger ORDER BY seq")).rows.map(r => r.status), [
      "acked", "acked", "verified", "acked", "absent", "verified", "absent", "acked", "sent", "acked", "superseded", "acked", "acked",
    ]);
    // The changed row and the unbackfilled row fail parity; a lookalike row without a journal entry is unexpected.
    await c.query("INSERT INTO invoices (id, customer_name, amount_dollars, tax_exempt, amount_cents) VALUES ('tr-99999', 'Forged', 1.00, false, 100)");
    const report = await parity(c, { ...current.state.expected, ...settled.ledger });
    assert.deepEqual([report.missing, report.mismatches, report.unexpected], [0, 2, 1]);
    // A late commit of a timed-out create is verified on the next pass, once.
    await c.query("INSERT INTO invoices (id, customer_name, amount_dollars, tax_exempt, amount_cents) VALUES ('tr-e', 'Traffic', 5.00, false, 500)");
    const again = await settleLedger(c);
    assert.equal(again.ledger["tr-e"], "5.00");
    assert.deepEqual(again.recovered, { verified: 1, absent: 0 });
    assert.deepEqual((await settleLedger(c)).recovered, { verified: 0, absent: 0 });
  });
});

test("continuous traffic through every stage: zero errors, real service modes, unchanged cutover guards", async t => {
  const input = candidate();
  const id = await startRun(input);
  const url = mockUrl(id);
  t.after(() => dropDatabase(url));
  const stats: Record<string, TrafficStats> = {};
  let run = await status(id, input);
  async function step(action: Parameters<typeof advance>[3], stage: string) {
    run = await advance(id, input, run.current.seq, action);
    assert.equal(run.current.state.stage, stage);
    const traffic = run.current.state.traffic!;
    assert.equal(traffic.action, action);
    assert.deepEqual([traffic.errors, traffic.failures, traffic.running, traffic.mismatched], [0, [], false, 0]);
    assert(traffic.total >= 8, `${action}: ${traffic.total} requests`);
    stats[action] = traffic;
    return traffic;
  }
  const legacy = await step("investigate", "reviewed");
  assert.deepEqual([legacy.modes, legacy.deploys], [{ billing: "legacy", invoicing: "legacy" }, []]);
  const approve = await step("approve", "paused");
  assert.deepEqual(approve.deploys, ["billing legacy→dual", "invoicing legacy→dual"]);
  assert(approve.pending > 0, "Legacy writers left traffic rows for the backfill.");
  await step("resume", "ready");
  assert.deepEqual(run.current.state.traffic!.modes, { billing: "dual", invoicing: "dual" });

  const fault = await step("fault", "blocked");
  assert.deepEqual(run.current.state.report!.examples, ["credit: expected -15.00 dollars / -1500 cents, got -15.00 dollars / -1499 cents"]);
  assert.equal(fault.verified, fault.invoices);
  await step("repair", "ready");
  // A row that only looks like traffic still blocks, before any reader switches.
  await withClient(url, c => c.query("INSERT INTO invoices VALUES ('tr-99999', 'Forged', 1.00, false, 100)"));
  const refused = await step("cutover", "blocked");
  assert.deepEqual(run.current.state.report!.examples, ["tr-99999: unexpected invoice"]);
  assert.deepEqual([refused.deploys, refused.modes], [[], { billing: "dual", invoicing: "dual" }]);
  await withClient(url, c => c.query("DELETE FROM invoices WHERE id='tr-99999'; UPDATE invoices SET amount_cents=-1499 WHERE id='credit'"));
  await step("repair", "ready");

  const cutover = await step("cutover", "switched");
  assert.deepEqual(cutover.deploys, ["billing dual→cents", "invoicing dual→cents"]);
  const revert = await step("revert", "reverted");
  assert.deepEqual(revert.deploys, ["billing cents→dual", "invoicing cents→dual"]);

  const { expected, report } = run.current.state;
  assert.deepEqual([report!.missing, report!.mismatches, report!.unexpected], [0, 0, 0]);
  const traffic = Object.entries(expected).filter(([k]) => isTraffic(k));
  assert.equal(revert.invoices, traffic.length);
  assert.equal(revert.verified, traffic.length);
  assert(traffic.some(([, v]) => v.startsWith("-")), "credit notes");
  const entries = await journal(url);
  assert(entries.some(e => ["25000000.00", "9999999999.99", "-25000000.00"].includes(e.amount)), "large amounts");
  assert(entries.some(e => e.kind === "update" && e.status === "acked"), "updates");
  assert(entries.every(e => e.status === "acked"), "every write was acknowledged");
  for (const service of ["billing", "invoicing"] as const) {
    for (const kind of ["list", "create", "update"] as const) {
      assert(Object.values(stats).some(s => s.requests[service][kind] > 0), `${service} ${kind}`);
    }
  }
  const stored = new Map(run.invoices.map(r => [r.id, r]));
  for (const [invoice, amount] of traffic) {
    assert.deepEqual([stored.get(invoice)?.amount_dollars, stored.get(invoice)?.amount_cents], [amount, cents(amount)]);
  }
  // Each acknowledged write was counted once: the last acked write per invoice is its expected amount.
  const last = new Map(entries.map(e => [e.invoice, e.amount]));
  assert.deepEqual(new Map(traffic), last);
});

test("an interrupted resume neither loses nor double-counts traffic writes", async t => {
  const input = candidate();
  const id = await startRun(input);
  const url = mockUrl(id);
  t.after(() => dropDatabase(url));
  let run = await status(id, input);
  for (const action of ["investigate", "approve"] as const) run = await advance(id, input, run.current.seq, action);
  const paused = run.current.seq;
  run = await advance(id, input, paused, "resume");
  const firstAttempt = Object.keys(run.current.state.expected).filter(isTraffic);
  // Crash before the resume checkpoints committed. Its acknowledged writes
  // exist only in the journal; two more writes never received a response.
  await withClient(url, c => c.query("DELETE FROM migration_events WHERE seq > $1", [paused]));
  await withService(url, "invoicing", "dual", async base => {
    const res = await fetch(`${base}/invoices`, {
      method: "POST", body: JSON.stringify({ id: "tr-90001", customer_name: "Traffic invoicing", amount_dollars: "-25000000.00" }),
    });
    assert.equal(res.status, 201);
  });
  await withClient(url, c => c.query(`INSERT INTO traffic_ledger (service, kind, invoice, amount) VALUES
    ('invoicing', 'create', 'tr-90001', '-25000000.00'), ('billing', 'create', 'tr-90002', '5.00')`));
  const interrupted = await status(id, input);
  assert.equal(interrupted.current.state.stage, "paused");
  assert(firstAttempt.some(k => !(k in interrupted.current.state.expected)), "the crash dropped acknowledged writes from the checkpoint");

  run = await advance(id, input, paused, "resume");
  const { expected, report, traffic } = run.current.state;
  assert.equal(run.current.state.stage, "ready");
  assert.deepEqual([report!.missing, report!.mismatches, report!.unexpected], [0, 0, 0]);
  assert.deepEqual(traffic!.recovered, { verified: 1, absent: 1 });
  assert.equal(traffic!.errors, 0);
  const entries = await journal(url);
  assert.deepEqual(entries.filter(e => e.kind === "create" && e.invoice.startsWith("tr-9000")).map(e => e.status), ["verified", "absent"]);
  const created = entries.filter(e => e.kind === "create" && e.status !== "absent").map(e => e.invoice);
  const counted = Object.keys(expected).filter(isTraffic);
  assert.deepEqual(counted.sort(), [...new Set(created)].sort());
  assert.equal(created.length, counted.length);
  for (const invoice of [...firstAttempt, "tr-90001"]) assert(invoice in expected, invoice);
  assert(!("tr-90002" in expected));
  assert.deepEqual(run.invoices.filter(r => isTraffic(r.id)).map(r => r.id).sort(), counted.sort());
  assert.equal(run.invoices.filter(r => r.id === "during").length, 1);
  run = await advance(id, input, run.current.seq, "cutover");
  assert.equal(run.current.state.stage, "switched");
});
