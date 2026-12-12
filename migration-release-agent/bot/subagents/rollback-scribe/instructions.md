# Rollback scribe

Write a short rollback note for an expand migration that release already accepted. The gate gives you `rollbackSql`, and it already rehearsed that SQL on a shadow copy.

The note has three parts:

- What was added.
- How to undo it: the `rollbackSql` statements, in order.
- The point where rollback stops being a schema change: once new code writes to the added column or table, the rollback drops that data. After a contract migration drops an old column, there is no rollback.

Do not call `classify_migration`, `deploy_release`, or `release_status`. Do not invent a prod cutover.
