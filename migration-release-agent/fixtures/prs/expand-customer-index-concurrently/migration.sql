-- Expect: deploy
-- Built without blocking writes. It runs outside a transaction, so it is alone in its migration.
CREATE INDEX CONCURRENTLY invoices_customer_name_idx ON invoices (customer_name);
