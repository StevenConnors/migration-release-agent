-- Expect: refuse (contract)
-- A rename is a drop for every reader that still uses the old name.
ALTER TABLE invoices RENAME COLUMN amount_dollars TO amount_usd;
