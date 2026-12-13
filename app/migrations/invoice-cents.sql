ALTER TABLE invoices ADD COLUMN amount_cents integer;
ALTER TABLE invoices ADD CONSTRAINT invoices_amount_cents_nonneg CHECK (amount_cents >= 0) NOT VALID;
