-- Expect: deploy
-- Checks existing rows against the constraint without blocking writes.
ALTER TABLE invoices VALIDATE CONSTRAINT invoices_amount_cents_nonneg;
