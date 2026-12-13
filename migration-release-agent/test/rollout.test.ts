import assert from "node:assert/strict";
import { test } from "node:test";
import { dropDatabase, withClient } from "../bot/lib/db.js";
import { isTraffic } from "../bot/lib/traffic.js";
import { candidate } from "../scripts/candidate.js";
import { actions, advance, mockUrl, startRun, status } from "../scripts/rollout.js";

test("two approvals, a resume, a refused cutover and a reversible service rollout", async t => {
  const input = candidate();
  const id = await startRun(input);
  t.after(() => dropDatabase(mockUrl(id)));
  await assert.rejects(advance(id, input, 0, "approve"), /Cannot approve/);
  let run = await advance(id, input, 0, "investigate");
  assert.equal(run.current.state.stage, "reviewed");
  assert.equal(run.invoices.every(r => r.amount_cents === null), true);
  assert.match(run.current.state.probes!.credit, /23514/);
  await assert.rejects(advance(id, input, 0, "approve"), /Stale/);
  await assert.rejects(advance(id, { ...input, hash: "other" }, 1, "approve"), /Stale/);
  const attempts = await Promise.allSettled([advance(id, input, 1, "approve"), advance(id, input, 1, "approve")]);
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  run = await status(id, candidate());
  assert.equal(run.current.state.stage, "paused");
  assert.equal(run.current.state.batches, 1);
  await assert.rejects(advance(id, input, run.current.seq, "cutover"), /Cannot cutover/);
  run = await advance(id, input, run.current.seq, "resume");
  assert.equal(run.current.state.stage, "ready");
  assert.equal(run.current.state.report!.rows, Object.keys(run.current.state.expected).length);
  assert.equal(Object.keys(run.current.state.expected).filter(k => !isTraffic(k)).length, 9);
  const ready = run.current.seq;
  run = await advance(id, input, ready, "fault");
  assert.equal(run.current.state.stage, "blocked");
  assert.equal(run.current.state.report!.mismatches, 1);
  await assert.rejects(advance(id, input, run.current.seq, "cutover"), /Cannot cutover/);
  run = await advance(id, input, run.current.seq, "repair");
  await assert.rejects(advance(id, input, ready, "cutover"), /Stale/);
  run = await advance(id, input, run.current.seq, "cutover");
  assert.equal(run.current.state.stage, "switched");
  run = await advance(id, input, run.current.seq, "revert");
  assert.equal(run.current.state.stage, "reverted");
  const expected = Object.keys(run.current.state.expected);
  assert.equal(expected.filter(k => !isTraffic(k)).length, 10);
  assert.deepEqual(run.current.state.report, { rows: expected.length, missing: 0, mismatches: 0, unexpected: 0, examples: [] });
  assert.equal(run.invoices.find(r => r.id === "after").amount_cents, "4210");
  assert.equal(run.invoices.find(r => r.id === "during").amount_dollars, "-7.25");
});

test("drift blocks release even after rehearsal; database selector cannot name billing", async t => {
  assert.throws(() => mockUrl("billing"));
  const input = candidate();
  const id = await startRun(input);
  t.after(() => dropDatabase(mockUrl(id)));
  await advance(id, input, 0, "investigate");
  await withClient(mockUrl(id), c => c.query("ALTER TABLE invoices ADD COLUMN manual text"));
  await assert.rejects(advance(id, input, 1, "approve"), /Schema drift/);
});

test("a retry after the canary POST commits verifies the existing invoice without writing twice", async t => {
  const input = candidate();
  const id = await startRun(input);
  t.after(() => dropDatabase(mockUrl(id)));
  let run = await status(id, input);
  for (const action of ["investigate", "approve", "resume", "cutover"] as const) {
    run = await advance(id, input, run.current.seq, action);
  }
  // Model the crash window: the service committed but the final event didn't.
  await withClient(mockUrl(id), c => c.query("DELETE FROM migration_events WHERE seq=$1", [run.current.seq]));
  const interrupted = await status(id, input);
  assert.equal(interrupted.current.action, "canary");
  assert.equal(interrupted.current.state.stage, "canary");
  assert.deepEqual(actions[interrupted.current.state.stage], ["cutover"]);
  await assert.rejects(advance(id, input, interrupted.current.seq, "fault"), /Cannot fault from canary/);
  // A saved pre-fix event must not re-enable the fault button either.
  await withClient(mockUrl(id), c => c.query(
    `UPDATE migration_events SET state=jsonb_set(state,'{stage}','"ready"') WHERE seq=$1`, [interrupted.current.seq],
  ));
  assert.equal((await status(id, input)).current.state.stage, "canary");
  await assert.rejects(advance(id, input, interrupted.current.seq, "fault"), /Cannot fault from canary/);
  run = await advance(id, input, interrupted.current.seq, "cutover");
  assert.equal(run.current.state.stage, "switched");
  assert.equal(run.invoices.filter(row => row.id === "after").length, 1);
});
