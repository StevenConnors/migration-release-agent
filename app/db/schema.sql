CREATE TABLE invoices (
  id text PRIMARY KEY,
  customer_name text NOT NULL,
  amount_dollars numeric(12, 2) NOT NULL,
  tax_exempt boolean NOT NULL DEFAULT false
);
