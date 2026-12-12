import { createHash } from "node:crypto";
import {
  asList,
  asNode,
  asString,
  columnRefs,
  parseStatements,
  stringValues,
  unwrap,
  unwrapAs,
  type AstNode,
  type ParsedStatement,
} from "./sql-parse.js";

export type Category = "expand" | "contract" | "backfill" | "locking" | "unverifiable" | "structure";

// The first category present, in this order, becomes the migration's phase.
const SEVERITY: Category[] = ["contract", "backfill", "locking", "unverifiable", "structure", "expand"];

// Table name -> columns the released application reads or writes.
export type LegacyContract = Record<string, string[]>;

export type StatementFinding = {
  index: number;
  sql: string;
  kind: string;
  category: Category;
  reason: string;
  remedy?: string;
};

export type Classification = {
  sha256: string;
  phase: Category;
  deployable: boolean;
  concurrent: boolean;
  statements: StatementFinding[];
  executable: string[];
  rollbackSql: string[];
};

type Verdict = { category: Category; reason: string; remedy?: string; rollback: string[] };

type Context = {
  contract: LegacyContract;
  newTables: Set<string>;
  newColumns: Set<string>;
};

const SERIAL_TYPES = new Set(["serial", "bigserial", "smallserial", "serial2", "serial4", "serial8"]);
const FAST_DEFAULT_FUNCS = new Set(["now", "transaction_timestamp", "statement_timestamp"]);
const SESSION_SETTINGS = new Set(["lock_timeout", "statement_timeout"]);

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function classifyMigration(sql: string, contract: LegacyContract): Promise<Classification> {
  const digest = sha256(sql);
  let parsed: ParsedStatement[];
  try {
    parsed = await parseStatements(sql);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return refusedWhole(digest, "unverifiable", `Does not parse as Postgres 16 SQL: ${message}`);
  }
  if (parsed.length === 0) {
    return refusedWhole(digest, "structure", "The migration has no SQL statements.");
  }

  const ctx: Context = { contract, newTables: new Set(), newColumns: new Set() };
  const verdicts = parsed.map((statement) => ({ statement, verdict: classifyStatement(statement, ctx) }));

  const concurrent = parsed.some((s) => s.kind === "IndexStmt" && s.node.concurrent === true);
  const mixed = concurrent && parsed.some(
    (s) => !(s.kind === "IndexStmt" && s.node.concurrent === true) && s.kind !== "VariableSetStmt",
  );
  if (mixed) {
    for (const entry of verdicts) {
      if (entry.statement.kind === "IndexStmt" && entry.statement.node.concurrent === true
        && entry.verdict.category === "expand") {
        entry.verdict = {
          category: "structure",
          reason: "CREATE INDEX CONCURRENTLY cannot run inside the transaction that protects the other statements.",
          remedy: "Move the concurrent index into its own migration.",
          rollback: [],
        };
      }
    }
  }

  const statements: StatementFinding[] = verdicts.map(({ statement, verdict }) => ({
    index: statement.index,
    sql: statement.sql,
    kind: statement.kind,
    category: verdict.category,
    reason: verdict.reason,
    ...(verdict.remedy ? { remedy: verdict.remedy } : {}),
  }));
  const phase = SEVERITY.find((category) => statements.some((s) => s.category === category)) ?? "expand";
  const rollbackSql = verdicts.slice().reverse().flatMap(({ verdict }) => verdict.rollback);

  return {
    sha256: digest,
    phase,
    deployable: phase === "expand",
    concurrent,
    statements,
    executable: parsed.map((s) => s.sql),
    rollbackSql,
  };
}

function refusedWhole(digest: string, category: Category, reason: string): Classification {
  return {
    sha256: digest,
    phase: category,
    deployable: false,
    concurrent: false,
    statements: [{ index: 0, sql: "", kind: "Migration", category, reason }],
    executable: [],
    rollbackSql: [],
  };
}

function classifyStatement(statement: ParsedStatement, ctx: Context): Verdict {
  const node = statement.node;
  switch (statement.kind) {
    case "CreateStmt":
      return createTable(node, ctx);
    case "AlterTableStmt":
      return alterTable(node, ctx);
    case "IndexStmt":
      return createIndex(node, ctx);
    case "CreateEnumStmt": {
      const name = qualified(stringValues(node.typeName));
      return expand(`Creates enum type ${name}.`, [`DROP TYPE IF EXISTS ${name}`]);
    }
    case "CreateSeqStmt": {
      const name = relation(node.sequence);
      return expand(`Creates sequence ${name.display}.`, [`DROP SEQUENCE IF EXISTS ${name.sql}`]);
    }
    case "ViewStmt": {
      const name = relation(node.view);
      if (node.replace === true) {
        return refuse("contract", `Replaces view ${name.display}, which release readers may depend on.`,
          "Create a new view under a new name and move readers to it.");
      }
      return expand(`Creates view ${name.display}.`, [`DROP VIEW IF EXISTS ${name.sql}`]);
    }
    case "CommentStmt":
      return expand("Changes a comment only.", []);
    case "VariableSetStmt": {
      const name = asString(node.name) ?? "";
      if (SESSION_SETTINGS.has(name)) return expand(`Sets ${name} for this migration.`, []);
      return refuse("structure", `SET ${name} is not allowed in a migration.`,
        "Only lock_timeout and statement_timeout may be set.");
    }
    case "TransactionStmt":
      return refuse("structure", "The migration manages its own transaction.",
        "Remove BEGIN and COMMIT. The gate wraps the migration in one transaction.");
    case "RenameStmt":
      return refuse("contract", "Renames an object. Every reader that uses the old name breaks.",
        "Add the new column or table, dual-write, and drop the old name in a later contract migration.");
    case "DropStmt":
      return refuse("contract", "Drops an object that release may still use.",
        "Ship the drop as a contract migration after release stops using the object.");
    case "TruncateStmt":
      return refuse("contract", "Deletes every row in the table.", "Truncation is never part of a release migration.");
    case "InsertStmt":
    case "UpdateStmt":
    case "DeleteStmt":
    case "MergeStmt":
    case "CopyStmt":
      return refuse("backfill", "Changes data inside a schema migration.",
        "Run it as a batched backfill job after the expand is live.");
    default:
      return refuse("unverifiable", `${statement.kind} is not on the expand allowlist, so the gate cannot prove what it changes.`,
        "Express the change as plain DDL, or ship it with a human review.");
  }
}

function createTable(node: AstNode, ctx: Context): Verdict {
  const name = relation(node.relation);
  if (asList(node.inhRelations).length > 0 || node.partbound) {
    return refuse("unverifiable", `Creates ${name.display} as a child of an existing table.`,
      "Attach partitions or inheritance with a human review.");
  }
  ctx.newTables.add(name.key);
  return expand(`Creates table ${name.display}.`, [`DROP TABLE IF EXISTS ${name.sql}`]);
}

function alterTable(node: AstNode, ctx: Context): Verdict {
  const name = relation(node.relation);
  if (asString(node.objtype) !== "OBJECT_TABLE") {
    return refuse("unverifiable", `ALTER on ${name.display} is not a table change the gate understands.`);
  }
  const isNew = ctx.newTables.has(name.key);
  const legacy = new Set(ctx.contract[name.key] ?? []);
  const verdicts = asList(node.cmds).map((cmd) => {
    const inner = unwrapAs(cmd, "AlterTableCmd") ?? {};
    if (isNew) return expand(`Changes ${name.display}, which this migration creates.`, []);
    return alterCommand(inner, name, legacy, ctx);
  });
  return combine(verdicts);
}

function alterCommand(cmd: AstNode, table: RelName, legacy: Set<string>, ctx: Context): Verdict {
  const subtype = asString(cmd.subtype) ?? "";
  const column = asString(cmd.name) ?? "";
  const isNewColumn = ctx.newColumns.has(`${table.key}.${column}`);

  switch (subtype) {
    case "AT_AddColumn":
      return addColumn(unwrapAs(cmd.def, "ColumnDef") ?? {}, table, ctx);
    case "AT_AddConstraint":
      return addConstraint(unwrapAs(cmd.def, "Constraint") ?? {}, table, legacy);
    case "AT_ValidateConstraint":
      return expand(`Validates ${column} on ${table.display} without blocking writes.`, []);
    case "AT_DropColumn":
      return refuse("contract", `Drops ${table.display}.${column}.`,
        "Ship the drop as a contract migration after release stops reading the column.");
    case "AT_DropConstraint":
      return refuse("contract", `Drops constraint ${column} on ${table.display}.`,
        "Ship it as a contract migration.");
    case "AT_SetNotNull":
      return refuse("contract", `Makes ${table.display}.${column} NOT NULL. Writers that omit it fail, and the check scans the table.`,
        "Add a CHECK (... IS NOT NULL) NOT VALID, validate it, then set NOT NULL in a contract migration.");
    case "AT_DropNotNull":
      if (legacy.has(column)) {
        return refuse("contract", `Makes ${table.display}.${column} nullable. The release app reads it as always present.`,
          "Loosen it in the contract phase, after readers handle NULL.");
      }
      return expand(`Makes ${table.display}.${column} nullable.`,
        [`ALTER TABLE ${table.sql} ALTER COLUMN ${ident(column)} SET NOT NULL`]);
    case "AT_AlterColumnType":
      if (legacy.has(column)) {
        return refuse("contract", `Changes the type of ${table.display}.${column}, which the release app uses.`,
          "Add a new column with the new type, dual-write, and drop the old one in a contract migration.");
      }
      return refuse("locking", `Changes the type of ${table.display}.${column}, which usually rewrites the table.`,
        "Add a new column with the new type and backfill it.");
    case "AT_ColumnDefault":
      if (isNewColumn) return expand(`Sets the default for new column ${table.display}.${column}.`, []);
      return refuse("contract", `Changes the default of existing column ${table.display}.${column}. Legacy inserts that rely on it change behavior.`,
        "Set defaults when the column is added, or change them in a reviewed contract migration.");
    default:
      return refuse("unverifiable", `ALTER TABLE ${subtype.replace(/^AT_/, "")} on ${table.display} is not on the expand allowlist.`);
  }
}

function addColumn(def: AstNode, table: RelName, ctx: Context): Verdict {
  const column = asString(def.colname) ?? "";
  const label = `${table.display}.${column}`;
  const constraints = asList(def.constraints)
    .map((c) => unwrapAs(c, "Constraint"))
    .filter((c): c is AstNode => c !== undefined);
  const types = constraints.map((c) => asString(c.contype));
  const notNull = types.includes("CONSTR_NOTNULL");
  const dflt = constraints.find((c) => c.contype === "CONSTR_DEFAULT");
  const typeName = stringValues(asNode(def.typeName)?.names);

  ctx.newColumns.add(`${table.key}.${column}`);
  const rollback = [`ALTER TABLE ${table.sql} DROP COLUMN IF EXISTS ${ident(column)}`];

  if (SERIAL_TYPES.has(typeName[typeName.length - 1] ?? "")) {
    return refuse("locking", `${label} is serial, so every existing row is filled from a sequence and the table is rewritten.`,
      "Add a plain bigint column, backfill it, then attach the sequence default later.");
  }
  if (types.includes("CONSTR_GENERATED") || types.includes("CONSTR_IDENTITY")) {
    return refuse("locking", `${label} is computed for every existing row, which rewrites the table.`,
      "Add a plain column and backfill it in batches.");
  }
  if (types.includes("CONSTR_PRIMARY") || types.includes("CONSTR_UNIQUE")) {
    return refuse("locking", `${label} builds a unique index while holding an exclusive lock on ${table.display}.`,
      "Add the column, then CREATE UNIQUE INDEX CONCURRENTLY in its own migration.");
  }
  if (types.includes("CONSTR_CHECK")) {
    return refuse("locking", `${label} has a CHECK that scans every row under an exclusive lock.`,
      "Add the column, then ADD CONSTRAINT ... NOT VALID and VALIDATE CONSTRAINT in later migrations.");
  }
  if (dflt && !isFastDefault(dflt.raw_expr)) {
    return refuse("locking", `${label} has a default that is not a constant, so Postgres rewrites every row.`,
      "Use a constant default, or add the column nullable and backfill it in batches.");
  }
  if (notNull && !dflt) {
    return refuse("contract", `${label} is NOT NULL without a default. Existing rows have no value, and the release app's inserts do not set it.`,
      "Add it nullable, or give it a constant default.");
  }
  if (types.includes("CONSTR_FOREIGN") && (notNull || dflt)) {
    return refuse("locking", `${label} references another table and starts with values, so every row is checked under lock.`,
      "Add the column nullable, then ADD CONSTRAINT ... FOREIGN KEY ... NOT VALID.");
  }
  return expand(`Adds ${label}${notNull ? " with a constant default" : ""}.`, rollback);
}

function addConstraint(constraint: AstNode, table: RelName, legacy: Set<string>): Verdict {
  const type = asString(constraint.contype) ?? "";
  const name = asString(constraint.conname);
  if (!name) {
    return refuse("structure", `Unnamed constraint on ${table.display}.`, "Name the constraint so it can be rolled back.");
  }
  const rollback = [`ALTER TABLE ${table.sql} DROP CONSTRAINT IF EXISTS ${ident(name)}`];

  if (type === "CONSTR_PRIMARY" || type === "CONSTR_UNIQUE" || type === "CONSTR_EXCLUSION") {
    return refuse("locking", `${name} builds an index on ${table.display} under an exclusive lock.`,
      "CREATE UNIQUE INDEX CONCURRENTLY in its own migration first.");
  }
  if (type !== "CONSTR_CHECK" && type !== "CONSTR_FOREIGN") {
    return refuse("unverifiable", `${type.replace(/^CONSTR_/, "")} constraint ${name} is not on the expand allowlist.`);
  }
  const columns = type === "CONSTR_CHECK"
    ? [...columnRefs(constraint.raw_expr)]
    : stringValues(constraint.fk_attrs);
  const touched = columns.filter((c) => legacy.has(c));
  if (touched.length > 0) {
    return refuse("contract", `${name} restricts ${touched.map((c) => `${table.display}.${c}`).join(", ")}, which the release app writes.`,
      "Keep new constraints off legacy columns until the contract phase.");
  }
  if (constraint.skip_validation !== true) {
    return refuse("locking", `${name} validates every existing row while blocking writes to ${table.display}.`,
      "Add it with NOT VALID, then VALIDATE CONSTRAINT in a later migration.");
  }
  return expand(`Adds ${name} on ${table.display} for new writes only (NOT VALID).`, rollback);
}

function createIndex(node: AstNode, ctx: Context): Verdict {
  const table = relation(node.relation);
  const name = asString(node.idxname);
  if (!name) {
    return refuse("structure", `Unnamed index on ${table.display}.`, "Name the index so it can be rolled back.");
  }
  const concurrent = node.concurrent === true;
  const indexSql = table.schema ? `${ident(table.schema)}.${ident(name)}` : ident(name);
  const rollback = [`DROP INDEX ${concurrent ? "CONCURRENTLY " : ""}IF EXISTS ${indexSql}`];

  if (ctx.newTables.has(table.key)) {
    return expand(`Indexes ${table.display}, which this migration creates.`, rollback);
  }
  if (!concurrent) {
    return refuse("locking", `${name} blocks every write to ${table.display} until the build finishes.`,
      "Use CREATE INDEX CONCURRENTLY, alone in its own migration.");
  }
  if (node.unique === true) {
    const legacy = new Set(ctx.contract[table.key] ?? []);
    const touched = [...columnRefs(node.indexParams)]
      .concat(asList(node.indexParams).map((p) => asString(unwrapAs(p, "IndexElem")?.name) ?? ""))
      .filter((c) => legacy.has(c));
    if (touched.length > 0) {
      return refuse("contract", `${name} makes ${[...new Set(touched)].join(", ")} unique. Legacy inserts that repeat a value start failing.`,
        "Add uniqueness in the contract phase, after the release writers are updated.");
    }
  }
  return expand(`Builds ${name} on ${table.display} without blocking writes.`, rollback);
}

function isFastDefault(expr: unknown): boolean {
  const wrapped = unwrap(expr);
  if (!wrapped) return false;
  const [kind, node] = wrapped;
  switch (kind) {
    case "A_Const":
    case "SQLValueFunction":
      return true;
    case "TypeCast":
      return isFastDefault(node.arg);
    case "A_ArrayExpr":
      return asList(node.elements).every(isFastDefault);
    case "FuncCall": {
      const name = stringValues(node.funcname).pop() ?? "";
      return FAST_DEFAULT_FUNCS.has(name) && asList(node.args).length === 0;
    }
    default:
      return false;
  }
}

type RelName = { key: string; display: string; sql: string; schema?: string };

function relation(value: unknown): RelName {
  const node = asNode(value) ?? {};
  const rel = asString(node.relname) ?? "";
  const schema = asString(node.schemaname);
  const key = schema && schema !== "public" ? `${schema}.${rel}` : rel;
  return {
    key,
    display: key,
    sql: schema ? `${ident(schema)}.${ident(rel)}` : ident(rel),
    ...(schema && schema !== "public" ? { schema } : {}),
  };
}

function qualified(parts: string[]): string {
  return parts.map(ident).join(".");
}

export function ident(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function expand(reason: string, rollback: string[]): Verdict {
  return { category: "expand", reason, rollback };
}

function refuse(category: Category, reason: string, remedy?: string): Verdict {
  return { category, reason, ...(remedy ? { remedy } : {}), rollback: [] };
}

function combine(verdicts: Verdict[]): Verdict {
  if (verdicts.length === 0) return refuse("structure", "ALTER TABLE has no commands.");
  const worst = SEVERITY.find((category) => verdicts.some((v) => v.category === category)) ?? "expand";
  const relevant = verdicts.filter((v) => v.category === worst);
  return {
    category: worst,
    reason: relevant.map((v) => v.reason).join(" "),
    ...(relevant.find((v) => v.remedy)?.remedy ? { remedy: relevant.find((v) => v.remedy)!.remedy } : {}),
    rollback: verdicts.slice().reverse().flatMap((v) => v.rollback),
  };
}
