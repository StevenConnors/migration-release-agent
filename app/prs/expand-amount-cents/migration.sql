-- Expand: store cents beside the legacy dollar amount.
-- Readers stay on amount_dollars until a later contract.
ALTER TABLE invoices ADD COLUMN amount_cents integer;
