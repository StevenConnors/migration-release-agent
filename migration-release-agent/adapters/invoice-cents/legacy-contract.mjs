// Operator-reviewed legacy SQL contract and compatibility checks for the
// billing and invoicing services. Used when the target application's
// legacy-queries.mjs contains only application SQL statements.

export const legacyContract = {
  invoices: ["id", "customer_name", "amount_dollars", "tax_exempt"],
};

const listInvoices =
  "SELECT id, customer_name, amount_dollars::text AS amount_dollars, tax_exempt FROM invoices ORDER BY id";

const getInvoice =
  "SELECT id, customer_name, amount_dollars::text AS amount_dollars, tax_exempt FROM invoices WHERE id = $1";

const insertInvoice =
  "INSERT INTO invoices (id, customer_name, amount_dollars, tax_exempt) VALUES ($1, $2, $3, $4)";

const updateAmount = "UPDATE invoices SET amount_dollars = $2 WHERE id = $1";

// Run inside a transaction that is rolled back. Credit notes are stored as
// negative invoices, so the checks include one.
export const compatChecks = [
  { name: "list invoices", sql: listInvoices, params: [] },
  { name: "read one invoice", sql: getInvoice, params: ["inv-1001"] },
  {
    name: "insert invoice",
    sql: insertInvoice,
    params: ["inv-compat-1", "Compat Check Ltd", "42.10", false],
  },
  {
    name: "insert credit note",
    sql: insertInvoice,
    params: ["inv-compat-2", "Compat Check Ltd", "-15.00", false],
  },
  { name: "update amount", sql: updateAmount, params: ["inv-1001", "121.75"] },
];
