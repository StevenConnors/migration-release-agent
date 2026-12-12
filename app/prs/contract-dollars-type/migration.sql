-- Expect: refuse (contract)
-- Changes a column the release app reads and rewrites the table.
ALTER TABLE invoices ALTER COLUMN amount_dollars TYPE numeric(14, 2);
