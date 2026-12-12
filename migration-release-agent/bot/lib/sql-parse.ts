import { loadModule, parseSync } from "libpg-query";

export type AstNode = Record<string, unknown>;

export type ParsedStatement = {
  index: number;
  sql: string;
  kind: string;
  node: AstNode;
};

let ready: Promise<void> | null = null;

async function ensureParser(): Promise<void> {
  ready ??= loadModule();
  await ready;
}

// Parses with the Postgres 16 grammar (libpg_query). Throws on a syntax error.
export async function parseStatements(sql: string): Promise<ParsedStatement[]> {
  await ensureParser();
  const tree = parseSync(sql) as { stmts?: unknown[] };
  const bytes = Buffer.from(sql, "utf8");
  const statements: ParsedStatement[] = [];

  for (const raw of tree.stmts ?? []) {
    const entry = asNode(raw);
    if (!entry) continue;
    const wrapped = unwrap(entry.stmt);
    if (!wrapped) continue;
    const start = typeof entry.stmt_location === "number" ? entry.stmt_location : 0;
    const length = typeof entry.stmt_len === "number" && entry.stmt_len > 0
      ? entry.stmt_len
      : bytes.length - start;
    const text = bytes.subarray(start, start + length).toString("utf8");
    statements.push({
      index: statements.length,
      sql: stripLeadingComments(text),
      kind: wrapped[0],
      node: wrapped[1],
    });
  }
  return statements;
}

function stripLeadingComments(text: string): string {
  let out = text.trim();
  for (;;) {
    if (out.startsWith("--")) {
      const end = out.indexOf("\n");
      out = end === -1 ? "" : out.slice(end + 1).trim();
      continue;
    }
    if (out.startsWith("/*")) {
      const end = out.indexOf("*/");
      out = end === -1 ? "" : out.slice(end + 2).trim();
      continue;
    }
    return out;
  }
}

export function asNode(value: unknown): AstNode | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as AstNode)
    : undefined;
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

// libpg_query wraps every node as { NodeType: { ...fields } }.
export function unwrap(value: unknown): [string, AstNode] | undefined {
  const node = asNode(value);
  if (!node) return undefined;
  const keys = Object.keys(node);
  if (keys.length !== 1) return undefined;
  const inner = asNode(node[keys[0]]);
  return inner ? [keys[0], inner] : undefined;
}

export function unwrapAs(value: unknown, kind: string): AstNode | undefined {
  const wrapped = unwrap(value);
  return wrapped && wrapped[0] === kind ? wrapped[1] : undefined;
}

export function stringValues(list: unknown): string[] {
  return asList(list)
    .map((item) => asString(unwrapAs(item, "String")?.sval))
    .filter((value): value is string => value !== undefined);
}

// Every column name referenced anywhere under a node.
export function columnRefs(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) columnRefs(item, found);
    return found;
  }
  const node = asNode(value);
  if (!node) return found;
  const ref = asNode(node.ColumnRef);
  if (ref) {
    const names = stringValues(ref.fields);
    if (names.length > 0) found.add(names[names.length - 1]);
    return found;
  }
  for (const child of Object.values(node)) columnRefs(child, found);
  return found;
}
