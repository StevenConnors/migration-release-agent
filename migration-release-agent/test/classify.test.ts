import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { appRoot, listFixtures, readReleaseTrain } from "../bot/lib/app-root.js";
import { classifyMigration, type Category } from "../bot/lib/classify.js";

const contract = { invoices: ["id", "customer_name", "amount_dollars", "tax_exempt"] };

async function phase(sql: string): Promise<Category> {
  return (await classifyMigration(sql, contract)).phase;
}

describe("expand statements", () => {
  const cases: Array<[string, string]> = [
    ["nullable column", "ALTER TABLE invoices ADD COLUMN amount_cents integer"],
    ["parameterized type", "ALTER TABLE invoices ADD COLUMN total numeric(12, 2)"],
    ["array type", "ALTER TABLE invoices ADD COLUMN tags text[] DEFAULT '{}'"],
    ["schema-qualified table", "ALTER TABLE public.invoices ADD COLUMN memo varchar(200)"],
    ["quoted identifier", 'ALTER TABLE invoices ADD COLUMN "Memo" text'],
    ["if not exists", "ALTER TABLE invoices ADD COLUMN IF NOT EXISTS memo text"],
    ["constant default", "ALTER TABLE invoices ADD COLUMN currency char(3) NOT NULL DEFAULT 'USD'"],
    ["cast default", "ALTER TABLE invoices ADD COLUMN retries integer NOT NULL DEFAULT 0::integer"],
    ["now() default", "ALTER TABLE invoices ADD COLUMN created_at timestamptz NOT NULL DEFAULT now()"],
    ["current_timestamp default", "ALTER TABLE invoices ADD COLUMN seen_at timestamptz DEFAULT current_timestamp"],
    ["several columns", "ALTER TABLE invoices ADD COLUMN a text, ADD COLUMN b integer"],
    ["nullable foreign key", "ALTER TABLE invoices ADD COLUMN parent_id text REFERENCES invoices (id)"],
    ["new table with constraints", "CREATE TABLE t (id bigserial PRIMARY KEY, x int UNIQUE CHECK (x > 0), inv text REFERENCES invoices (id) ON DELETE CASCADE)"],
    ["index on a new table", "CREATE TABLE t (id int); CREATE INDEX t_id_idx ON t (id)"],
    ["concurrent index", "CREATE INDEX CONCURRENTLY invoices_tax_idx ON invoices (tax_exempt)"],
    ["concurrent unique index off legacy columns", "CREATE UNIQUE INDEX CONCURRENTLY invoices_cents_key ON invoices (amount_cents)"],
    ["NOT VALID check on a new column", "ALTER TABLE invoices ADD CONSTRAINT c CHECK (amount_cents >= 0) NOT VALID"],
    ["NOT VALID foreign key", "ALTER TABLE invoices ADD CONSTRAINT f FOREIGN KEY (parent_id) REFERENCES invoices (id) NOT VALID"],
    ["validate constraint", "ALTER TABLE invoices VALIDATE CONSTRAINT c"],
    ["enum type", "CREATE TYPE invoice_status AS ENUM ('draft', 'paid')"],
    ["sequence", "CREATE SEQUENCE invoice_numbers"],
    ["view", "CREATE VIEW open_invoices AS SELECT id FROM invoices"],
    ["comment that says drop", "COMMENT ON COLUMN invoices.amount_dollars IS 'we will drop this later'"],
    ["lock timeout setting", "SET lock_timeout = '2s'; ALTER TABLE invoices ADD COLUMN memo text"],
    ["default on a column added in the same migration", "ALTER TABLE invoices ADD COLUMN n int; ALTER TABLE invoices ALTER COLUMN n SET DEFAULT 1"],
    ["drop not null on a non-legacy column", "ALTER TABLE invoices ALTER COLUMN amount_cents DROP NOT NULL"],
  ];
  for (const [name, sql] of cases) {
    test(name, async () => assert.equal(await phase(sql), "expand"));
  }
});

describe("refused statements", () => {
  const cases: Array<[string, string, Category]> = [
    ["drop column", "ALTER TABLE invoices DROP COLUMN amount_dollars", "contract"],
    ["drop table", "DROP TABLE invoices", "contract"],
    ["drop index", "DROP INDEX CONCURRENTLY IF EXISTS invoices_customer_name_idx", "contract"],
    ["rename column", "ALTER TABLE invoices RENAME COLUMN amount_dollars TO amount_usd", "contract"],
    ["rename table", "ALTER TABLE invoices RENAME TO bills", "contract"],
    ["legacy column type", "ALTER TABLE invoices ALTER COLUMN amount_dollars TYPE numeric(14, 2)", "contract"],
    ["set not null", "ALTER TABLE invoices ALTER COLUMN amount_cents SET NOT NULL", "contract"],
    ["drop not null on a legacy column", "ALTER TABLE invoices ALTER COLUMN customer_name DROP NOT NULL", "contract"],
    ["default on an existing column", "ALTER TABLE invoices ALTER COLUMN tax_exempt SET DEFAULT true", "contract"],
    ["not null without default", "ALTER TABLE invoices ADD COLUMN region text NOT NULL", "contract"],
    ["check on a legacy column", "ALTER TABLE invoices ADD CONSTRAINT c CHECK (amount_dollars >= 0) NOT VALID", "contract"],
    ["unique index on a legacy column", "CREATE UNIQUE INDEX CONCURRENTLY k ON invoices (lower(customer_name))", "contract"],
    ["truncate", "TRUNCATE invoices", "contract"],
    ["replace view", "CREATE OR REPLACE VIEW open_invoices AS SELECT id FROM invoices", "contract"],
    ["update", "UPDATE invoices SET amount_cents = 1", "backfill"],
    ["insert", "INSERT INTO invoices (id, customer_name, amount_dollars) VALUES ('x', 'y', 1)", "backfill"],
    ["delete", "DELETE FROM invoices", "backfill"],
    ["blocking index", "CREATE INDEX invoices_customer_idx ON invoices (customer_name)", "locking"],
    ["volatile default", "ALTER TABLE invoices ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid()", "locking"],
    ["serial column", "ALTER TABLE invoices ADD COLUMN seq serial", "locking"],
    ["unique column", "ALTER TABLE invoices ADD COLUMN email text UNIQUE", "locking"],
    ["inline check", "ALTER TABLE invoices ADD COLUMN qty int CHECK (qty > 0)", "locking"],
    ["validated check", "ALTER TABLE invoices ADD CONSTRAINT c CHECK (amount_cents >= 0)", "locking"],
    ["identity column", "ALTER TABLE invoices ADD COLUMN n int GENERATED ALWAYS AS IDENTITY", "locking"],
    ["non-legacy type change", "ALTER TABLE invoices ALTER COLUMN amount_cents TYPE bigint", "locking"],
    ["foreign key with a default", "ALTER TABLE invoices ADD COLUMN parent_id text DEFAULT 'inv-1001' REFERENCES invoices (id)", "locking"],
    ["DO block", "DO $$ BEGIN PERFORM 1; END $$", "unverifiable"],
    ["function", "CREATE FUNCTION f() RETURNS int LANGUAGE sql AS 'SELECT 1'", "unverifiable"],
    ["trigger", "CREATE TRIGGER t BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION f()", "unverifiable"],
    ["syntax error", "ALTER TABLE invoices ADD COLUMN", "unverifiable"],
    ["empty file", "-- nothing here", "structure"],
    ["explicit transaction", "BEGIN; ALTER TABLE invoices ADD COLUMN memo text; COMMIT", "structure"],
    ["concurrent index mixed with DDL", "ALTER TABLE invoices ADD COLUMN memo text; CREATE INDEX CONCURRENTLY m ON invoices (memo)", "structure"],
    ["unnamed index", "CREATE INDEX CONCURRENTLY ON invoices (tax_exempt)", "structure"],
    ["other session setting", "SET search_path = evil", "structure"],
  ];
  for (const [name, sql, expected] of cases) {
    test(name, async () => assert.equal(await phase(sql), expected));
  }

  test("one contract statement refuses the whole file", async () => {
    const plan = await classifyMigration(
      "ALTER TABLE invoices ADD COLUMN amount_cents integer; ALTER TABLE invoices DROP COLUMN amount_dollars;",
      contract,
    );
    assert.equal(plan.deployable, false);
    assert.deepEqual(plan.statements.map((s) => s.category), ["expand", "contract"]);
  });

  test("every refusal carries a remedy", async () => {
    for (const [, sql] of cases.filter(([name]) => !["syntax error", "empty file", "function", "trigger"].includes(name))) {
      const plan = await classifyMigration(sql, contract);
      for (const s of plan.statements.filter((s) => s.category !== "expand")) {
        assert.ok(s.remedy, `no remedy for: ${sql}`);
      }
    }
  });
});

describe("rollback SQL", () => {
  test("undoes statements in reverse order", async () => {
    const plan = await classifyMigration(
      "CREATE TYPE s AS ENUM ('a'); ALTER TABLE invoices ADD COLUMN x s, ADD COLUMN y int;",
      contract,
    );
    assert.deepEqual(plan.rollbackSql, [
      "ALTER TABLE invoices DROP COLUMN IF EXISTS y",
      "ALTER TABLE invoices DROP COLUMN IF EXISTS x",
      "DROP TYPE IF EXISTS s",
    ]);
  });

  test("drops a concurrent index concurrently", async () => {
    const plan = await classifyMigration("CREATE INDEX CONCURRENTLY i ON invoices (tax_exempt)", contract);
    assert.deepEqual(plan.rollbackSql, ["DROP INDEX CONCURRENTLY IF EXISTS i"]);
  });

  test("quotes identifiers that need it", async () => {
    const plan = await classifyMigration('ALTER TABLE invoices ADD COLUMN "Memo" text', contract);
    assert.deepEqual(plan.rollbackSql, ['ALTER TABLE invoices DROP COLUMN IF EXISTS "Memo"']);
  });
});

describe("fixtures", () => {
  test("every fixture is on the release train", () => {
    const listed = new Set(readReleaseTrain().map((stop) => stop.fixture));
    assert.deepEqual(listFixtures().filter((name) => !listed.has(name)), []);
  });

  for (const stop of readReleaseTrain()) {
    test(`${stop.fixture} classifies as ${stop.expect}`, async () => {
      const sql = readFileSync(path.join(appRoot(), "prs", stop.fixture, "migration.sql"), "utf8");
      const header = /^-- Expect: (deploy|refuse)(?: \((\w+)\))?/m.exec(sql);
      assert.ok(header, "missing '-- Expect:' header");
      assert.equal(header[1], stop.expect);
      const plan = await classifyMigration(sql, contract);
      assert.equal(plan.deployable, stop.expect === "deploy");
      if (header[2]) assert.equal(plan.phase, header[2]);
    });
  }
});
