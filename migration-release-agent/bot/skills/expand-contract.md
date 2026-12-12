---
description: Use when a pull request contains a database migration that might be deployed to release. Covers expand versus contract and the release boot.
---

# Expand / contract release gate

1. Read the migration SQL from the pull request. For a local fixture, pass its folder name (`expand-amount-cents`, `contract-drop-dollars`, or `mixed-add-and-drop`).
2. Call `classify_migration` with that fixture or SQL.
3. When `deployable` is false, stop. Report the phase and each violation. Do not call `deploy_release`.
4. When `deployable` is true, call `deploy_release` with `environment` set to `release`.
5. When the deploy result says the expand was accepted, delegate the rollback note to the `rollback-scribe` subagent. Pass it the migration id and the SQL. Put that note in the reply.
6. Never set `environment` to `prod`. Prod stays closed until a person runs a later contract change.

Release stays on the old columns for reads. An expand adds a nullable column or a new table. A drop, rename, data rewrite, or `NOT NULL` without a default is a contract, and release does not receive it.
