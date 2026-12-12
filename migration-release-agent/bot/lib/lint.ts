export type MigrationPhase = "expand" | "contract" | "refused";

export type LintResult = {
  phase: MigrationPhase;
  deployable: boolean;
  statements: number;
  violations: string[];
};

const ALLOWED =
  /^(alter\s+table\s+[a-z_][a-z0-9_]*\s+add\s+column\s+[a-z_][a-z0-9_]*\s+[a-z][a-z0-9_]*(\s+null|\s+not\s+null\s+default\s+\S+|\s+default\s+\S+)?|create\s+table\s+[a-z_][a-z0-9_]*\s*\([^;]+\)|create\s+(unique\s+)?index\s+[a-z_][a-z0-9_]*\s+on\s+[a-z_][a-z0-9_]*\s*\([^;]+\)|comment\s+on\s+(table|column)\s+[a-z0-9_.]+\s+is\s+'[^']*')$/i;

export function lintMigration(sql: string): LintResult {
  const statements = splitSql(sql);
  const violations: string[] = [];
  let sawContract = false;

  if (statements.length === 0) {
    violations.push("Migration has no SQL statements.");
  }

  for (const statement of statements) {
    const compact = statement.replace(/\s+/g, " ").trim();
    if (isContract(compact)) {
      sawContract = true;
      violations.push(`Contract statement is not deployable to release: ${compact}`);
      continue;
    }
    if (!ALLOWED.test(compact)) {
      violations.push(`Statement is not an expand: ${compact}`);
      continue;
    }
    if (
      /^alter\s+table\b/i.test(compact) &&
      /\bnot\s+null\b/i.test(compact) &&
      !/\bdefault\b/i.test(compact)
    ) {
      violations.push(`ADD COLUMN is NOT NULL without a default: ${compact}`);
    }
  }

  const phase: MigrationPhase =
    violations.length === 0 ? "expand" : sawContract ? "contract" : "refused";

  return {
    phase,
    deployable: phase === "expand",
    statements: statements.length,
    violations,
  };
}

function isContract(compact: string): boolean {
  return /\b(drop|truncate|delete|insert|update|rename)\b/i.test(compact)
    || /\balter\s+column\b/i.test(compact)
    || /\bset\s+not\s+null\b/i.test(compact);
}

export function splitSql(sql: string): string[] {
  const stripped = stripComments(sql);
  const parts: string[] = [];
  let current = "";
  let quote: "'" | "\"" | null = null;

  for (let i = 0; i < stripped.length; i += 1) {
    const char = stripped[i];
    if (quote) {
      current += char;
      if (char === quote) {
        if (stripped[i + 1] === quote) {
          current += stripped[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";") {
      const statement = current.trim();
      if (statement) parts.push(statement);
      current = "";
      continue;
    }
    current += char;
  }

  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripComments(sql: string): string {
  let out = "";
  let quote: "'" | "\"" | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    const next = sql[i + 1];
    if (quote) {
      out += char;
      if (char === quote) {
        if (next === quote) {
          out += next;
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (char === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 1;
      out += " ";
      continue;
    }
    out += char;
  }
  return out;
}
