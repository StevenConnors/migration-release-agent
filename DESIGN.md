# A release gate can pass the wrong change

## The problem

Two services share a PostgreSQL database. A developer wants to replace decimal dollar storage with integer cents, without breaking the public invoice API. The [incoming PR](https://github.com/StevenConnors/demo-db-migration/pull/2) looks compatible: a nullable column and a check marked `NOT VALID`. Old inserts still work because they omit the new field. The problem surfaces only when the new field is populated.

The schema permits $25,000,000, or 2,500,000,000 cents. That exceeds the maximum signed 32-bit value of 2,147,483,647. A second counterexample comes from the service's compatibility tests: a credit of −$15.00. PostgreSQL enforces the new check on updates even when it hasn't scanned historical rows. The first backfill could fail on either invoice. Running the original DDL and booting the old services proves neither case.

## What an agent contributes

The SDK reviewer receives the business objective and numbered source excerpts. It must connect the schema and proposed units with a business example and the shared handler behind both service entry points. It submits replacement SQL, rollout decisions, findings with checked citations and a plan. Unsupported proposals return a tool error so the model can revise them. A structured artifact is the handoff, not free-form instructions sent to a database.

The prototype deliberately restricts the answer space. The agent can propose a **nullable signed bigint** and select dual writes. The operator supplies a reviewed adapter (`migration-release-agent/adapters/invoice-cents/`), not arbitrary model-generated application code or pre-baked target-repo flags. The runner verifies the inspection and adapter hash for imported artifacts. A passing check means this particular recipe worked on this workload; it does not establish that the model inferred every dependency. The original gate alone, the saved proposal replay and a fresh model turn are three distinct experiments.

## Release protocol

1. **Investigate without applying.** Pin the source revision and compute a hash over the candidate, findings, evidence and local application sources. Run the two original failure probes in independent rolled-back transactions. Rehearse the corrected schema and its inverse on a disposable shadow, run legacy compatibility writes and check conversion of eight synthetic rows.
2. **Expand with approval.** Commit DDL, the schema ledger and release event together. Exercise an old writer alongside a dual writer. Demonstrate the stale non-null amount they can produce, retire that old process and correct the known test update. Keep reads on dollars.
3. **Backfill and verify.** Use three-row batches and row locks; update only null destinations. Checkpoints commit with the batch. New inserts and updates normalize decimal precision once in PostgreSQL and write both representations together. An independent verifier uses decimal strings and `BigInt`, compares IDs against the baseline plus known writes, and treats missing, extra or mismatched rows as failures. A worker finding no unlocked work is not proof of parity.
   Throughout every step, bounded synthetic users read, create and update invoices through both services in the modes deployed at that point. Each service updates only invoices it created, so the mixed legacy/dual window cannot leave stale cents on another writer's rows; the penny probe shows what happens otherwise. A write-ahead journal records every write before it is sent. Strict parity runs at a write fence: new writes wait, in-flight ones settle and acknowledged amounts join the expected values. A write whose response was lost counts only if PostgreSQL holds its exact amount, so a resumed step neither loses nor double-counts writes.
4. **Canary with separate approval.** Recheck equality immediately before switching. Compare billing on cents against invoicing on dollars, then exercise both on cents. Verify the API's exact dollar strings and read-source headers. Insert another invoice and read it back through both clients.
5. **Recover.** Restore dollar readers without discarding the new representation. The shadow's destructive inverse is not a recovery plan once new writes exist. The final proof is ten expected invoices, including both writes during rollout, plus every acknowledged traffic invoice, with no differences and no failed requests.

## Evidence and limits

`./demo migration` is reproducible without an account. It uses a saved solution, real PostgreSQL transactions and real HTTP processes. `--ui` records local operator actions. `--github` checks the pinned pull head; the live SDK GitHub channel separately reads the PR metadata and blobs. Tests exercise the channel with pinned responses and the tool handoff without a paid turn. A credentialed live run is needed to measure model performance.

This is not a fleet manager. The workload is synthetic and small (a few dozen requests per step), process lifetimes simulate deployments, and old writers are drained only within the harness. Promotion would require reviewed workload identities, network isolation, external approval records, a full writer inventory, realistic data volumes and sustained parity under production traffic. Contract work should remain a separate proposal until every consumer has migrated, telemetry shows no legacy reads or writes through an agreed observation period, and operators approve a recovery plan. There is no production or drop action here.
