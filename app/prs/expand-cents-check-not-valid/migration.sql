-- Expect: deploy
-- New writes must keep cents non-negative. NOT VALID skips the full-table scan.
-- amount_cents is not part of the legacy contract, so release writers are unaffected.
ALTER TABLE invoices
  ADD CONSTRAINT invoices_amount_cents_nonneg CHECK (amount_cents >= 0) NOT VALID;
