-- Expect: refuse (contract)
-- The expand half does not make the drop safe. The whole file is refused.
ALTER TABLE invoices ADD COLUMN amount_cents integer;
ALTER TABLE invoices DROP COLUMN amount_dollars;
