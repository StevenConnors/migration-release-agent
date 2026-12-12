-- Expect: refuse (structure)
-- CREATE INDEX CONCURRENTLY cannot run inside the transaction that protects the ALTER.
ALTER TABLE invoices ADD COLUMN notes text;
CREATE INDEX CONCURRENTLY invoices_notes_idx ON invoices (notes);
