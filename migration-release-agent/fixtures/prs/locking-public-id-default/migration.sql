-- Expect: refuse (locking)
-- gen_random_uuid() is volatile, so Postgres rewrites every row under an exclusive lock.
ALTER TABLE invoices ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
