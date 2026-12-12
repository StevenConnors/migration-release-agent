ALTER TABLE invoices ADD COLUMN amount_cents integer;
ALTER TABLE invoices DROP COLUMN amount_dollars;
