-- Expect: deploy
-- A new enum and three new columns. Constant and now() defaults do not rewrite the table,
-- and legacy inserts that omit these columns still succeed.
CREATE TYPE invoice_status AS ENUM ('draft', 'issued', 'paid', 'void');

ALTER TABLE invoices
  ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD',
  ADD COLUMN status invoice_status,
  ADD COLUMN issued_at timestamptz DEFAULT now();
