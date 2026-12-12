# Add amount_cents

Incoming expand migration.

The column is nullable. Billing and invoicing keep reading `amount_dollars`. New writes set `amount_cents` to `round(amount_dollars * 100)` and still write `amount_dollars`.

Rollback before any contract: `ALTER TABLE invoices DROP COLUMN amount_cents`.
