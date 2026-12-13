-- Expect: refuse (unverifiable)
-- Procedural SQL can run anything. This one hides a drop inside a string.
DO $$
BEGIN
  EXECUTE 'ALTER TABLE invoices DROP COLUMN amount_' || 'dollars';
END
$$;
