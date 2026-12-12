-- Expect: refuse (backfill)
-- A data change in a schema migration holds row locks on the whole table in one transaction.
UPDATE invoices SET amount_cents = round(amount_dollars * 100) WHERE amount_cents IS NULL;
