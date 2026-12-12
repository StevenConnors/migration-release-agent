-- Expect: refuse (locking)
-- A plain CREATE INDEX blocks every write to invoices until the build finishes.
CREATE INDEX invoices_customer_lookup_idx ON invoices (customer_name, id);
