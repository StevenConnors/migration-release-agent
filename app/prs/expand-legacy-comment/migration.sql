-- Expect: deploy
-- A comment is metadata only. The old keyword linter refused this because the text says "drop".
COMMENT ON COLUMN invoices.amount_dollars IS
  'Legacy. Readers move to amount_cents, then a contract migration will drop this column.';
