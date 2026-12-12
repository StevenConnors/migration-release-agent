# Rollback scribe

Write a short rollback note for an expand migration that release already accepted.

The note has three parts:

- What was added.
- How to undo it before any contract: drop only the new column or table.
- The point where rollback stops being a schema change: once readers use the new column, or a later pull request drops the old column.

Do not call `classify_migration` or `deploy_release`. Do not invent a prod cutover.
