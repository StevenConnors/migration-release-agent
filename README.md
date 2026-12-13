# Migration Engineer: preserve the credit note

Billing and invoicing share PostgreSQL. [The developer’s request](https://github.com/StevenConnors/demo-db-migration/pull/2) adds integer cents and forbids negative amounts. **Both statements pass the old gate.** Yet a −$15 credit note violates the check during backfill, and a $25,000,000 invoice overflows a 32-bit integer in cents. The demo catches both failures, verifies a replacement, changes the services and proves they can switch back.

## Run one complete migration

Use Node 22.13+ with npm, and Docker Compose or PostgreSQL 16 server binaries. Start from this branch with `APP_DIR` and `RELEASE_DATABASE_URL` unset. The first run checks out the billing app from [demo-db-migration](https://github.com/StevenConnors/demo-db-migration) at the pinned base commit, installs dependencies and starts local Postgres. Use an isolated dev machine with port 54329 reserved for this project.

```sh
./demo migration                  # one command; saved proposal, live tests, simulated approvals
./demo migration --github --ui    # interactive review; fetches the pinned demo PR
```

For the second command, open the **loopback URL printed by the CLI**. Omit `--github` to use the local scenario without fetching GitHub. The input PR is intentionally flawed; do not merge it. `--github` fetches and checks its pinned head and reads the legacy code from its base, never checking out or executing the head. The console rechecks the input on actions. It doesn't claim that the PR is still open or approved.

1. **Run shadow rehearsal.** Compare the conversion errors with the replacement SQL, findings and dual-write adapter. No release DDL yet.
2. **Approve mock release.** The controller commits the signed `bigint` expansion, demonstrates a stale value caused by overlapping writers, retires the old process, reconciles that known update and pauses after one batch.
3. **Resume with live write.** Invoicing posts another credit during the interruption. Compare every ID and amount with independent expected values, then compare both services’ HTTP responses.
4. **Inject 1¢ mismatch.** Cutover must stop. Repair only the known fault, recheck and separately **approve read cutover**. Billing switches first, followed by invoicing.
5. **Revert reads to dollars.** The $42.10 invoice written after cutover must still exist. Download **Evidence** for the revision, diff, stage history, comparison results, traffic metrics and synthetic rows.

Users keep working during every step. Synthetic clients list, create (including credits and $25,000,000 invoices) and update invoices through both services while their processes roll from legacy to dual writes, to cents reads and back. Each write is journaled before it is sent. Acknowledged writes join the expected amounts; a write without a response counts only when PostgreSQL holds its exact amount. Parity runs at a brief write fence, so the guards are unchanged. The console's **Live traffic** panel and each CLI step report requests, failures (expected 0), p50/p95 latency and verified traffic invoices.

Each run uses a fresh local `mig_*` database, not `billing`. CLI replay deletes its own database; interactive runs retain theirs for inspection. To resume, repeat the same interactive command with `--resume <printed-run-id>` and unchanged code/artifact. Approvals bind to the candidate hash and current event sequence. These local buttons model operator decisions, not authenticated enterprise approvals.

## Where the AI runs

`./demo migration --live --ui` starts a billable Grok SDK turn on the bundled scenario after you sign in. It requires a successful inspection followed by a proposal, never falls back silently, and saves the proposal for reuse. A live GitHub event uses the **separate** [SDK channel and artifact handoff](migration-release-agent/README.md). Replay uses a saved Cloud Agent solution, **not** a recording of a Grok turn. PostgreSQL work and HTTP requests run each time.

```mermaid
sequenceDiagram
  participant Dev as Developer
  participant AI as Grok SDK reviewer
  participant Ops as Operator
  participant Run as Trusted local runner
  participant DB as PostgreSQL + services
  Dev->>AI: PR event or local objective
  AI->>AI: Inspect pinned evidence, reason about both consumers
  AI-->>Ops: Cited proposal, replacement SQL and reviewed adapter
  Ops->>Run: Import proposal or replay saved candidate
  Run->>DB: Probe original, rehearse replacement + rollback on shadow
  DB-->>Ops: Conversion failures and passing candidate checks
  Ops->>Run: Approve mock release
  Run->>DB: Expand, dual-write, pause and resume batches
  alt Parity fails
    Run-->>Ops: Refuse cutover; keep dollar reads
  else Fresh parity passes
    Ops->>Run: Approve cutover
    Run->>DB: Compare canary, switch both services, write invoice
    Ops->>Run: Revert reads
    Run->>DB: Verify dollar reads still include new invoice
  end
```

**Scope:** This is a single reviewed migration recipe. The model supplies cited findings, SQL and rollout decisions. Trusted code admits only the reviewed expansion, pairs it with an existing adapter and executes the checks. The runner starts real service processes for each version and keeps them under bounded synthetic traffic while a step runs; it does not steer a persistent fleet. Real deployment infrastructure, open-ended code repair, real role-based approval, production and destructive cleanup are not implemented. See the [design brief](DESIGN.md).

## Original structural gate (separate lab)

These older commands use the configured `billing` database. **`all` and `reset` destroy and recreate that database.** They are not needed for the migration walkthrough.

```sh
./demo all
```

That resets release, runs all 19 incoming migrations in `migration-release-agent/fixtures/prs/` in order, and prints a scorecard. It exits non-zero if any migration lands differently than its first line says it should.

```text
fixture                             phase         expect  result    stopped at
expand-amount-cents                 expand        deploy  deploy    -
expand-cents-check-not-valid        expand        deploy  deploy    -
expand-validate-cents-check         expand        deploy  deploy    -
expand-invoice-lines                expand        deploy  deploy    -
expand-currency-and-status          expand        deploy  deploy    -
expand-customer-index-concurrently  expand        deploy  deploy    -
expand-legacy-comment               expand        deploy  deploy    -
locking-customer-index              locking       refuse  refuse    classify
locking-public-id-default           locking       refuse  refuse    classify
contract-region-not-null            contract      refuse  refuse    classify
contract-unique-customer            contract      refuse  refuse    classify
contract-dollars-check              contract      refuse  refuse    classify
contract-drop-dollars               contract      refuse  refuse    classify
contract-rename-dollars             contract      refuse  refuse    classify
contract-dollars-type               contract      refuse  refuse    classify
mixed-add-and-drop                  contract      refuse  refuse    classify
backfill-amount-cents               backfill      refuse  refuse    classify
unverifiable-do-block               unverifiable  refuse  refuse    classify
structure-mixed-concurrent          structure     refuse  refuse    classify

19 migrations, 7 expected to deploy, 0 mismatch(es), 3.3s.
```

Other commands:

```sh
./demo expand-amount-cents        # one migration; exit 0 deployed, 2 refused
./demo expand-amount-cents prod   # refused: prod is closed
./demo status                     # ledger, pending migrations, drift
./demo reset                      # release back to the baseline
```

`./demo` installs npm dependencies on first run and starts the release Postgres on 127.0.0.1:54329. It uses Docker when a daemon is running. Otherwise it starts a local cluster from the Postgres server binaries. On a Cloud Agent VM without either, install Postgres once:

```sh
sudo apt-get install -y postgresql
```

## The release stages

```mermaid
flowchart TD
  pr[Incoming migration.sql] --> classify{classify<br/>Postgres 16 parse tree}
  classify -->|contract, backfill, locking,<br/>unverifiable, structure| refuseC[Refused with a remedy<br/>release not touched]
  classify -->|expand| target{target}
  target -->|prod| refuseT[Refused: prod is closed]
  target -->|release| lock{lock<br/>one deploy at a time}
  lock -->|held by another deploy| retry[Refused, retryable]
  lock --> ledger{ledger<br/>schema_migrations in release}
  ledger -->|same id and checksum| verify
  ledger -->|same id, file changed| refuseL[Refused: edited after apply]
  ledger -->|new| drift{drift<br/>release = baseline + ledger?}
  drift -->|no| refuseD[Refused: hand change on release]
  drift -->|yes| rehearse{rehearse on a shadow copy<br/>schema rules, app queries, rollback}
  rehearse -->|fails| refuseR[Refused: release not touched]
  rehearse --> apply{apply<br/>one transaction, lock timeout,<br/>ledger row in the same commit}
  apply -->|busy table| retry
  apply --> verify{verify on release<br/>schema rules, app queries, boot}
  verify -->|fails| rollback[Applied, not verified:<br/>run the rollback SQL]
  verify --> done[Deployed]
```

Every result lists all nine stages with `passed`, `failed`, or `skipped`, so a reviewer can see where a migration stopped and why. A failure before `apply` means release was not touched.

| Stage | What it checks |
| --- | --- |
| classify | Each statement against the expand allowlist and the release app's legacy contract (`app/services/legacy-queries.mjs` or the operator-reviewed fallback in `migration-release-agent/adapters/invoice-cents/legacy-contract.mjs`). It returns rollback SQL for an expand and a remedy for each refusal. |
| target | Only `release`. |
| lock | A Postgres advisory lock, so two pull requests cannot deploy at once. |
| ledger | `schema_migrations` in the release database stores id, checksum, and SQL. A retry is a no-op. A file edited after apply is refused. |
| drift | Builds a shadow from the baseline plus every ledger migration and compares its schema with release. A hand change on release stops the deploy. |
| rehearse | On that shadow: applies the migration, checks the expand rules on the real catalog (nothing removed, no type change, no new NOT NULL, no table rewrite, no invalid index), runs every release app query, then applies the rollback SQL and checks that it restores the schema. |
| apply | One transaction with `lock_timeout` (3 s) and `statement_timeout` (60 s). The ledger row commits with the schema change. A concurrent index runs on its own, outside a transaction. |
| verify | The same schema rules and app queries on release, then both services boot and serve `/invoices`. |

## What the gate covers

| Deploys | Refuses |
| --- | --- |
| `ADD COLUMN` of any type, nullable or with a constant or `now()` default, one or several per `ALTER` | `DROP`, `RENAME`, `TRUNCATE`, type changes, `SET NOT NULL` |
| `CREATE TABLE` with any constraints, and indexes on that new table | `NOT NULL` without a default on an existing table |
| `CREATE INDEX CONCURRENTLY`, alone in its migration | Plain `CREATE INDEX` on an existing table |
| `ADD CONSTRAINT ... NOT VALID`, then `VALIDATE CONSTRAINT` | Validated `CHECK` or `FOREIGN KEY`, and `UNIQUE` or `PRIMARY KEY` on an existing table |
| `CREATE TYPE ... AS ENUM`, `CREATE SEQUENCE`, `CREATE VIEW` | Volatile defaults, `serial`, identity, and generated columns on an existing table |
| `COMMENT ON`, `SET lock_timeout`, `SET statement_timeout` | Constraints, unique indexes, or default changes on a column the release app uses |
| | `INSERT`, `UPDATE`, `DELETE` (backfill jobs, not migrations) |
| | `DO`, functions, triggers, and anything else off the allowlist |
| | `BEGIN`/`COMMIT`, a concurrent index mixed with other DDL, unnamed indexes or constraints |

## Blind spots

Fixed in this version:

| Blind spot | Before | Now |
| --- | --- | --- |
| Classifier | A keyword regex. It refused `numeric(12,2)`, a comment containing "drop", and `ON DELETE CASCADE`, and it allowed a blocking `CREATE INDEX`. | The Postgres 16 parser, rules for each statement type, and 61 table-driven test cases. |
| Lock and rewrite risk | Not modeled. | Non-concurrent indexes, volatile defaults, and validated constraints are refused. The rehearsal also catches a table rewrite from the catalog. |
| Partial apply | Statements ran one by one with no transaction. | One transaction with the ledger row inside it. A failure rolls back everything, and a test proves it. |
| Busy release table | `ALTER` could queue behind live traffic indefinitely. | `lock_timeout` fails fast, rolls back, and returns `retryable: true`. |
| Ledger | A JSON file next to the database, keyed by name. An edited migration was skipped silently, and a database reset left it stale. | A table inside release, with a checksum. An edited migration is refused. |
| Hand changes on release | Invisible. | Caught by the drift stage. |
| Concurrent deploys | Could interleave. | Serialized by an advisory lock. |
| Release app writes | Only a `SELECT` was checked. | Every query the release app runs, including a negative credit-note insert, in a rolled-back transaction, on the shadow and on release. |
| A classifier rule that is wrong | No second line of defense. | The rehearsal checks the real resulting schema. Tests feed it a drop hidden in a `DO` block, a volatile default, and a constraint that rejects credit notes, with the classifier bypassed. All three are caught. |
| Rollback | A note written by the model. | Rollback SQL is generated and rehearsed on the shadow, which proves it restores the schema. The model explains it. |
| Model in the trust path | `deploy_release` accepted raw SQL from the model. | No SDK deployment tool. The structural CLI reads its own fixtures; the migration runner validates its candidate independently. |
| Exit codes | `./demo` exited 0 on a refusal. | 0 deployed, 2 refused, 1 error. `./demo all` fails on any mismatch. |

Still open:

| Blind spot | Why it matters | What would close it |
| --- | --- | --- |
| Input breadth | GitHub intake is deliberately limited to one example change and one repository. | Add reviewed transformation policies and event fixtures for other changes. |
| Rehearsal data volume | The shadow holds three seed rows. Rewrite and lock detection hold at any size, but duration does not. | Rehearse on a restored, sanitized snapshot, and record timings per stage. |
| Hand-maintained legacy contract | A query the services run but `legacy-queries.mjs` omits is unprotected. | Derive the contract from `pg_stat_statements` on release, or fail CI when a service query is not listed. |
| Semantics | The migration walkthrough has independent amount checks for this one conversion; the structural gate does not. | Define domain-specific invariants for each new transformation. |
| Hosted reach | A hosted deployment needs a network path to release, and `RELEASE_DATABASE_URL` as a secret. | Run the gate on a self-hosted worker inside the release network. |
| Human approval | UI decisions are local and replay simulates them. | Verify external reviewer identity and protected environment approvals on the exact artifact. |
| Coverage by choice | `ALTER TYPE ... ADD VALUE`, partitions, triggers, and functions are refused. | Add rules when a team needs them, each with a rehearsal test. |

## Repo layout

| Path | Role |
| --- | --- |
| `.app-checkout/` | Git-ignored checkout of [demo-db-migration](https://github.com/StevenConnors/demo-db-migration) at the commit pinned in `migration-release-agent/bot/lib/app-source.ts`: the mock billing platform with schema, seed, both services, and legacy queries. `./demo` creates it and refuses one with local changes. |
| `migration-release-agent/` | The agent: classifier, pipeline, tools, skill, evals, gate fixtures (`fixtures/prs/`), reviewed rollout adapter (`adapters/invoice-cents/`), and tests. See `migration-release-agent/README.md`. |
| `demo` | One command for the scorecard, a single migration, status, or reset. |

The agent's model never decides that a migration is safe. Classification, the stages, and the apply are code. The model chooses which tool to call and explains the result, including the remedy and the rollback.
