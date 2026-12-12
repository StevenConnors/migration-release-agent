-- Expect: deploy
-- A new table can carry any constraint and a plain index: nothing reads it yet.
CREATE TABLE invoice_lines (
  id bigserial PRIMARY KEY,
  invoice_id text NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
  description text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0)
);

CREATE INDEX invoice_lines_invoice_id_idx ON invoice_lines (invoice_id);
