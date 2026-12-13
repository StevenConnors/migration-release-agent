---
description: Investigate any proposed PostgreSQL migration against actual application behavior, rehearse it on a shadow database, and prepare an expand/contract review.
---

# Expand / contract review

Use `inspect_change`, `read_repo_file`, `rehearse_migration`, and `propose_change` for the proposed PR and source evidence. A playground investigation is a local scenario, not a live GitHub review.

1. Start with `inspect_change` (`{}`). Review the incoming SQL, its structural `classification`, `app/db/schema.sql`, and `repoFiles`.
2. Call `read_repo_file` to trace relevant service entry points, shared HTTP handlers, query modules, and fixtures under `app/`. Identify which operations, wire formats, and column contracts must keep working during a rolling deployment. Cite exact `app/path:line` references from the returned lines.
3. Compare the entire representable domain, not only seed rows. Check numeric bounds, signs, nullability, defaults, locks, and constraints on historical rows versus new inserts, updates, and backfills.
4. Run `rehearse_migration` on a disposable shadow database to verify expand safety, compatibility queries, and rollback restoration. Include rolled-back `probes` (plain `SELECT`/`INSERT`/`UPDATE`/`DELETE`) when needed to prove edge-case failures (such as negative credit notes or integer overflow) or confirm that a replacement DDL passes.
5. Choose the right `verdict` for `propose_change`:
   - `"approve"`: incoming SQL is already a safe, backwards-compatible expand (`deployable: true`) with no semantic or lock defects. Omit `sql` or pass `null`.
   - `"changes_requested"`: incoming SQL has fixable lock or schema/domain defects (for example, `CREATE INDEX` -> `CREATE INDEX CONCURRENTLY`, or narrowing type/check -> wider nullable expand column). Supply the complete replacement expand DDL in `sql` without comments or Markdown, and rehearse it first. For invoice amount migrations, also set `signedCents` and `dualWrite`.
   - `"refuse"`: incoming SQL is inherently a contract, backfill, or destructive change (such as `DROP COLUMN`, `RENAME`, `UPDATE` backfill, or `SET NOT NULL` on an active table) that cannot be safely shipped as a single expand DDL. Omit `sql` or pass `null`, and explain the phased expand/backfill/contract alternative in `plan`.
6. Describe the application transition separately: which reads and writes change, how conversions stay exact, rollout order, restartable backfill, parity checks, cutover criteria, and rollback at each step. Defer destructive cleanup to a separate reviewed contract PR.
7. Stage the proposal only. The host pairs supported invoice-cents decisions with a reviewed adapter. Never claim that a migration has been deployed to release or production.

## Explicit fixture or draft reviews

Use `classify_migration` (and optionally `rehearse_migration`) for named fixtures or pasted draft SQL. An expand is structurally additive, not proof of application compatibility. Flag contract changes, backfills, blocking DDL, unverifiable SQL, or invalid migration structure, and explain each refusal and remedy.
