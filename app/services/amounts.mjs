// Match the legacy parameter order. Coerce to the column's scale before
// deriving cents so PostgreSQL applies identical rounding to both columns.
export const insertInvoice = `
  INSERT INTO invoices (id, customer_name, amount_dollars, amount_cents, tax_exempt)
  VALUES ($1, $2, $3::numeric(12,2), ($3::numeric(12,2) * 100)::bigint, $4)`;

export const updateAmount = `
  UPDATE invoices
  SET amount_dollars = $2::numeric(12,2),
      amount_cents = ($2::numeric(12,2) * 100)::bigint
  WHERE id = $1`;

export const listInvoices = `
  SELECT id, customer_name, (amount_cents * 0.01::numeric)::text AS amount_dollars, tax_exempt
  FROM invoices ORDER BY id`;
