---
description: Use when a pull request contains a database migration that might go to release. Covers the categories, the remedies, and the release stages.
---

# Expand / contract release gate

1. Find the migration folder under `app/prs/` (one `migration.sql` per pull request).
2. Call `classify_migration` with the fixture name.
3. When `deployable` is false, stop. For each statement that is not `expand`, report its category, reason, and remedy. Do not call `deploy_release`.
4. When `deployable` is true, call `deploy_release` with the fixture name and `environment: "release"`.
5. Read `stages` in order. Report the first stage that failed and its detail. When every stage passed, delegate the rollback note to `rollback-scribe`.
6. Never set `environment` to `prod`.

## Categories

| Category | Meaning |
| --- | --- |
| expand | Additive and safe while the release app runs. Deployable. |
| contract | Removes, renames, or tightens something the release app uses. |
| backfill | Changes data. Belongs in a batched job, not a migration. |
| locking | Blocks writes or rewrites the table. |
| unverifiable | Procedural or unsupported SQL the gate cannot reason about. |
| structure | The file is shaped wrong, such as a concurrent index mixed with other DDL. |

## Stages after classify

`target` refuses prod. `lock` allows one deploy at a time. `ledger` skips a migration already applied and refuses one edited after apply. `drift` refuses when release no longer matches baseline plus ledger. `rehearse` applies the migration to a shadow copy, checks the schema, runs the release app's queries, and rehearses the rollback. `apply` runs in one transaction with a lock timeout. `verify` checks the schema, runs the release app's queries, and boots both services.

A failure before `apply` means release was not touched. A `retryable` failure (busy table, another deploy) can be retried unchanged.
