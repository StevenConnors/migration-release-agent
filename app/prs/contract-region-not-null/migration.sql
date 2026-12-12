-- Expect: refuse (contract)
-- Existing rows have no region, and the release app's insert does not set one.
ALTER TABLE invoices ADD COLUMN region text NOT NULL;
