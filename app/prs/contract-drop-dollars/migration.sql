-- Expect: refuse (contract)
-- Release still reads amount_dollars.
ALTER TABLE invoices DROP COLUMN amount_dollars;
