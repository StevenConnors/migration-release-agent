-- Expect: deploy
-- Store cents beside the legacy dollar amount. Readers stay on amount_dollars.
ALTER TABLE invoices ADD COLUMN amount_cents integer;
