import type pg from "pg";
import type { LegacyContract } from "./classify.js";

export type Snapshot = {
  relations: Record<string, { kind: string; filenode: number }>;
  columns: Record<string, { type: string; notNull: boolean; default: string | null }>;
  indexes: Record<string, { table: string; def: string; valid: boolean }>;
  constraints: Record<string, { def: string; validated: boolean }>;
  enums: Record<string, string[]>;
};

const USER_SCHEMAS = "n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')";
const QUALIFIED = (rel: string) =>
  `CASE WHEN n.nspname = 'public' THEN ${rel}.relname ELSE n.nspname || '.' || ${rel}.relname END`;

// Reads the user schema from the catalogs. The ledger table is excluded.
export async function snapshotSchema(client: pg.Client): Promise<Snapshot> {
  const relations = await client.query<{ name: string; kind: string; filenode: string }>(`
    SELECT ${QUALIFIED("c")} AS name, c.relkind::text AS kind, c.relfilenode::text AS filenode
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS} AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relname <> 'schema_migrations'`);
  const columns = await client.query<{ name: string; type: string; not_null: boolean; dflt: string | null }>(`
    SELECT ${QUALIFIED("c")} || '.' || a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS dflt
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE ${USER_SCHEMAS} AND a.attnum > 0 AND NOT a.attisdropped
      AND c.relkind IN ('r', 'p', 'v', 'm') AND c.relname <> 'schema_migrations'`);
  const indexes = await client.query<{ name: string; tbl: string; def: string; valid: boolean }>(`
    SELECT ${QUALIFIED("i")} AS name, ${QUALIFIED("t")} AS tbl,
           pg_get_indexdef(x.indexrelid) AS def, x.indisvalid AS valid
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${USER_SCHEMAS} AND t.relname <> 'schema_migrations'`);
  const constraints = await client.query<{ name: string; def: string; validated: boolean }>(`
    SELECT ${QUALIFIED("t")} || '.' || con.conname AS name, pg_get_constraintdef(con.oid) AS def,
           con.convalidated AS validated
    FROM pg_constraint con
    JOIN pg_class t ON t.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE ${USER_SCHEMAS} AND t.relname <> 'schema_migrations'`);
  const enums = await client.query<{ name: string; labels: string[] }>(`
    SELECT CASE WHEN n.nspname = 'public' THEN t.typname ELSE n.nspname || '.' || t.typname END AS name,
           array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_type t
    JOIN pg_enum e ON e.enumtypid = t.oid
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${USER_SCHEMAS}
    GROUP BY 1`);

  return {
    relations: Object.fromEntries(relations.rows.map((r) => [r.name, { kind: r.kind, filenode: Number(r.filenode) }])),
    columns: Object.fromEntries(columns.rows.map((r) => [r.name, { type: r.type, notNull: r.not_null, default: r.dflt }])),
    indexes: Object.fromEntries(indexes.rows.map((r) => [r.name, { table: r.tbl, def: r.def, valid: r.valid }])),
    constraints: Object.fromEntries(constraints.rows.map((r) => [r.name, { def: r.def, validated: r.validated }])),
    enums: Object.fromEntries(enums.rows.map((r) => [r.name, r.labels])),
  };
}

// The schema without physical storage ids, as stable sorted lines. Two databases
// with the same logical schema produce the same lines.
// `ignoreValidation` treats a NOT VALID constraint and its validated form as equal.
export function schemaLines(snapshot: Snapshot, options: { ignoreValidation?: boolean } = {}): string[] {
  const lines: string[] = [];
  for (const [name, r] of Object.entries(snapshot.relations)) lines.push(`relation ${name} ${r.kind}`);
  for (const [name, c] of Object.entries(snapshot.columns)) {
    lines.push(`column ${name} ${c.type}${c.notNull ? " not null" : ""}${c.default ? ` default ${c.default}` : ""}`);
  }
  for (const [name, i] of Object.entries(snapshot.indexes)) lines.push(`index ${name} ${i.def}${i.valid ? "" : " INVALID"}`);
  for (const [name, c] of Object.entries(snapshot.constraints)) {
    lines.push(options.ignoreValidation
      ? `constraint ${name} ${constraintBody(c.def)}`
      : `constraint ${name} ${c.def}${c.validated ? "" : " NOT VALIDATED"}`);
  }
  for (const [name, labels] of Object.entries(snapshot.enums)) lines.push(`enum ${name} (${labels.join(", ")})`);
  return lines.sort();
}

function constraintBody(def: string): string {
  return def.replace(/ NOT VALID$/, "");
}

export function diffSchemas(expected: Snapshot, actual: Snapshot, options: { ignoreValidation?: boolean } = {}): string[] {
  const want = new Set(schemaLines(expected, options));
  const have = new Set(schemaLines(actual, options));
  return [
    ...[...want].filter((line) => !have.has(line)).map((line) => `missing: ${line}`),
    ...[...have].filter((line) => !want.has(line)).map((line) => `unexpected: ${line}`),
  ];
}

// What an expand may not do to the schema the release app already runs on.
export function expandViolations(before: Snapshot, after: Snapshot, contract: LegacyContract): string[] {
  const problems: string[] = [];

  for (const [name, rel] of Object.entries(before.relations)) {
    const now = after.relations[name];
    if (!now) {
      problems.push(`Relation ${name} was removed.`);
      continue;
    }
    if (rel.kind === "r" && now.filenode !== rel.filenode) {
      problems.push(`Table ${name} was rewritten. Every row was copied under an exclusive lock.`);
    }
  }

  for (const [name, col] of Object.entries(before.columns)) {
    const now = after.columns[name];
    if (!now) {
      problems.push(`Column ${name} was removed.`);
      continue;
    }
    if (now.type !== col.type) problems.push(`Column ${name} changed type from ${col.type} to ${now.type}.`);
    if (!col.notNull && now.notNull) problems.push(`Column ${name} became NOT NULL.`);
    const [table, column] = splitColumn(name);
    if ((contract[table] ?? []).includes(column) && now.default !== col.default) {
      problems.push(`Default of legacy column ${name} changed.`);
    }
  }

  for (const [name, col] of Object.entries(after.columns)) {
    if (before.columns[name]) continue;
    const [table] = splitColumn(name);
    if (before.relations[table] && col.notNull && col.default === null) {
      problems.push(`New column ${name} is NOT NULL without a default.`);
    }
  }

  for (const [name, index] of Object.entries(before.indexes)) {
    if (!after.indexes[name] || after.indexes[name].def !== index.def) problems.push(`Index ${name} was removed or changed.`);
  }
  for (const [name, index] of Object.entries(after.indexes)) {
    if (!index.valid) problems.push(`Index ${name} is INVALID. A concurrent build failed part way.`);
  }
  for (const [name, constraint] of Object.entries(before.constraints)) {
    const now = after.constraints[name];
    if (!now || constraintBody(now.def) !== constraintBody(constraint.def)) {
      problems.push(`Constraint ${name} was removed or changed.`);
    } else if (constraint.validated && !now.validated) {
      problems.push(`Constraint ${name} is no longer validated.`);
    }
  }
  for (const [name, labels] of Object.entries(before.enums)) {
    const now = after.enums[name] ?? [];
    if (labels.some((label) => !now.includes(label))) problems.push(`Enum ${name} lost a value.`);
  }
  return problems;
}

function splitColumn(name: string): [string, string] {
  const at = name.lastIndexOf(".");
  return [name.slice(0, at), name.slice(at + 1)];
}
