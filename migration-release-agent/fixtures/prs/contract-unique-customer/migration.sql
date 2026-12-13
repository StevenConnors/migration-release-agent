-- Expect: refuse (contract)
-- Concurrent, so it does not lock. It still rejects legacy inserts for a repeat customer.
CREATE UNIQUE INDEX CONCURRENTLY invoices_customer_name_key ON invoices (customer_name);
