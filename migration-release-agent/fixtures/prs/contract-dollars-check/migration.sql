-- Expect: refuse (contract)
-- NOT VALID still applies to new writes. The release app stores credit notes as negative amounts.
ALTER TABLE invoices
  ADD CONSTRAINT invoices_amount_dollars_nonneg CHECK (amount_dollars >= 0) NOT VALID;
