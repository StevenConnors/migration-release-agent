import assert from "node:assert/strict";
import type pg from "pg";

const defectAmounts = { credit: "-15.00", overflow: "25000000.00" };

export async function seedEdgeCases(client: pg.Client): Promise<void> {
  await client.query(`
    INSERT INTO invoices (id, customer_name, amount_dollars) VALUES
      ('credit', 'Credit note', $1),
      ('large', 'Large invoice', $2),
      ('penny', 'One cent', 0.01),
      ('min', 'Minimum numeric(12,2)', -9999999999.99),
      ('max', 'Maximum numeric(12,2)', 9999999999.99)
  `, [defectAmounts.credit, defectAmounts.overflow]);
}

// Each probe owns a transaction on the unexpanded baseline. Only the UPDATE
// may produce the expected error; setup failures must never count as evidence.
export async function demonstrateDefects(client: pg.Client): Promise<{ credit: string; overflow: string }> {
  async function probe(kind: keyof typeof defectAmounts) {
    const dollars = defectAmounts[kind];
    const check = kind === "credit";
    const expected = check ? { code: "23514", constraint: "invoices_amount_cents_nonneg" } : { code: "22003" };
    await client.query("BEGIN");
    try {
      await client.query(
        "INSERT INTO invoices (id, customer_name, amount_dollars) VALUES ('defect-probe', 'Probe', $1)",
        [dollars],
      );
      await client.query("ALTER TABLE invoices ADD COLUMN amount_cents integer");
      if (check) {
        await client.query(`ALTER TABLE invoices ADD CONSTRAINT invoices_amount_cents_nonneg
                            CHECK (amount_cents >= 0) NOT VALID`);
      }
      await assert.rejects(
        client.query("UPDATE invoices SET amount_cents = amount_dollars * 100 WHERE id = 'defect-probe'"),
        expected,
        `Expected the integer backfill to reject ${dollars} dollars`,
      );
      const amount = `${dollars} dollars (${cents(dollars)} cents)`;
      return check
        ? `CHECK (amount_cents >= 0) NOT VALID rejects a credit of ${amount} [${expected.code}].`
        : `${amount} overflows integer [${expected.code}].`;
    } finally {
      await client.query("ROLLBACK");
    }
  }

  return { credit: await probe("credit"), overflow: await probe("overflow") };
}

// The caller owns commit/rollback. Zero means no *unlocked* work this pass.
export async function backfillBatch(client: pg.Client, limit: number): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Batch limit must be a positive integer");
  const { rowCount } = await client.query(`
    WITH batch AS (
      SELECT id FROM invoices
      WHERE amount_cents IS NULL
      ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED
    )
    UPDATE invoices AS i SET amount_cents = (i.amount_dollars * 100)::bigint
    FROM batch WHERE i.id = batch.id AND i.amount_cents IS NULL
  `, [limit]);
  return rowCount ?? 0;
}

// Independent of the worker's SQL: shift the decimal point as text, then
// normalize signs and leading zeros. Never round a fractional cent or NaN.
export function cents(dollars: string): string | null {
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2})0*)?$/.exec(dollars);
  if (!match) return null;
  const [, sign, whole, fraction = ""] = match;
  return BigInt(`${sign}${whole}${fraction.padEnd(2, "0")}`).toString();
}

// Count absent/extra IDs separately. A matched row with NULL cents or one
// or both amounts wrong contributes exactly one mismatch.
export async function parity(client: pg.Client, expected: Record<string, string>): Promise<{
  rows: number; missing: number; mismatches: number; unexpected: number; examples: string[];
}> {
  const { rows } = await client.query<{ id: string; dollars: string; cents: string | null }>(`
    SELECT id, amount_dollars::text AS dollars, amount_cents::text AS cents FROM invoices ORDER BY id
  `);
  const remaining = new Map(Object.entries(expected));
  const examples: string[] = [];
  const example = (message: string) => {
    if (examples.length < 5) examples.push(message);
  };
  let mismatches = 0;
  let unexpected = 0;
  for (const row of rows) {
    const dollars = remaining.get(row.id);
    if (dollars === undefined) {
      unexpected++;
      example(`${row.id}: unexpected invoice`);
      continue;
    }
    remaining.delete(row.id);
    const wanted = cents(dollars);
    if (wanted === null || cents(row.dollars) !== wanted || row.cents !== wanted) {
      mismatches++;
      example(`${row.id}: expected ${dollars} dollars / ${wanted ?? "invalid"} cents, ` +
        `got ${row.dollars} dollars / ${row.cents ?? "NULL"} cents`);
    }
  }
  for (const id of remaining.keys()) example(`${id}: missing invoice`);
  return { rows: rows.length, missing: remaining.size, mismatches, unexpected, examples };
}
