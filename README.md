# Release migration gate

Billing and invoicing share one Postgres database, and the released code still reads and writes `amount_dollars`. An incoming migration reaches **release** only when it is expand-only and passes every release stage. Anything else is refused with a reason and a remedy. Prod is closed.

```sh
./demo all
```

That resets release, runs all 19 incoming migrations in `app/prs/` in order, and prints a scorecard. It exits non-zero if any migration lands differently than its first line says it should.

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
| classify | Each statement against the expand allowlist and the release app's contract (`app/services/legacy-queries.mjs`). It returns rollback SQL for an expand and a remedy for each refusal. |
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
| Model in the trust path | `deploy_release` accepted raw SQL from the model. | It reads and checksums the file itself. Raw SQL is review-only. |
| Exit codes | `./demo` exited 0 on a refusal. | 0 deployed, 2 refused, 1 error. `./demo all` fails on any mismatch. |

Still open:

| Blind spot | Why it matters | What would close it |
| --- | --- | --- |
| Real pull request input | The tools read `app/prs/<name>/migration.sql`. A hosted agent woken by GitHub does not yet fetch the migration file from the pull request's head commit. | Fetch the file by head SHA in host code (`ctx.host.github`), and key the ledger by that SHA. |
| Rehearsal data volume | The shadow holds three seed rows. Rewrite and lock detection hold at any size, but duration does not. | Rehearse on a restored, sanitized snapshot, and record timings per stage. |
| Hand-maintained legacy contract | A query the services run but `legacy-queries.mjs` omits is unprotected. | Derive the contract from `pg_stat_statements` on release, or fail CI when a service query is not listed. |
| Semantics | Both columns can agree on a wrong value, such as a bad rounding rule. | Parity checks between old and new columns once dual-write starts. |
| Hosted reach | A hosted deployment needs a network path to release, and `RELEASE_DATABASE_URL` as a secret. | Run the gate on a self-hosted worker inside the release network. |
| Human approval | Release deploys without a person in the loop. Prod and contract migrations are not built. | `needsApproval` on `deploy_release`, and a separate prod tool behind branch protection. |
| Coverage by choice | `ALTER TYPE ... ADD VALUE`, partitions, triggers, and functions are refused. | Add rules when a team needs them, each with a rehearsal test. |

## Repo layout

| Path | Role |
| --- | --- |
| `app/` | Mock billing platform: schema, seed, both services, the legacy query contract, and 19 incoming migrations. See `app/README.md`. |
| `migration-release-agent/` | The agent: classifier, pipeline, tools, skill, evals, and tests. See `migration-release-agent/README.md`. |
| `demo` | One command for the scorecard, a single migration, status, or reset. |

The agent's model never decides that a migration is safe. Classification, the stages, and the apply are code. The model chooses which tool to call and explains the result, including the remedy and the rollback.
