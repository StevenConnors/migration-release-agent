import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

export const DEFAULT_RELEASE_URL = "postgres://release:release@127.0.0.1:54329/billing";

export function releaseUrl(): string {
  return process.env.RELEASE_DATABASE_URL ?? DEFAULT_RELEASE_URL;
}

export function lockTimeoutMs(): number {
  return Number(process.env.RELEASE_LOCK_TIMEOUT_MS ?? 3000);
}

export function statementTimeoutMs(): number {
  return Number(process.env.RELEASE_STATEMENT_TIMEOUT_MS ?? 60000);
}

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

export function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.slice(1));
}

export async function connect(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  return client;
}

export async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(url);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

// Starts the local release server through app/scripts/release-db.sh when the
// URL points at the default local port and nothing is listening yet.
export async function ensureServer(url: string, appRoot: string): Promise<void> {
  const admin = withDatabase(url, "postgres");
  if (await canConnect(admin)) return;
  const parsed = new URL(url);
  const local = ["127.0.0.1", "localhost"].includes(parsed.hostname) && parsed.port === "54329";
  if (!local) throw new Error(`Cannot reach the release database at ${parsed.host}.`);

  const result = await run("sh", [path.join(appRoot, "scripts", "release-db.sh"), "up"], appRoot);
  if (result.code !== 0) throw new Error(`Release database did not start: ${result.output.trim()}`);
  for (let i = 0; i < 40; i += 1) {
    if (await canConnect(admin)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Release database did not accept connections.");
}

async function canConnect(url: string): Promise<boolean> {
  try {
    await withClient(url, async (client) => client.query("SELECT 1"));
    return true;
  } catch {
    return false;
  }
}

export async function databaseExists(url: string): Promise<boolean> {
  return withClient(withDatabase(url, "postgres"), async (client) => {
    const { rowCount } = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName(url)]);
    return (rowCount ?? 0) > 0;
  });
}

// Drops and recreates the database in `url`, then loads the baseline schema and seed rows.
export async function recreateFromBaseline(url: string, appRoot: string): Promise<void> {
  const name = databaseName(url);
  await withClient(withDatabase(url, "postgres"), async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${quote(name)} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${quote(name)}`);
  });
  await withClient(url, async (client) => {
    await client.query(readFileSync(path.join(appRoot, "db", "schema.sql"), "utf8"));
    await client.query(readFileSync(path.join(appRoot, "fixtures", "seed.sql"), "utf8"));
  });
}

export async function dropDatabase(url: string): Promise<void> {
  await withClient(withDatabase(url, "postgres"), async (client) => {
    await client.query(`DROP DATABASE IF EXISTS ${quote(databaseName(url))} WITH (FORCE)`);
  });
}

export function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export type StatementError = Error & { statementIndex: number; code?: string };

// Runs statements in one transaction with lock and statement timeouts, or one by
// one when the migration holds CREATE INDEX CONCURRENTLY. `after` runs inside
// the same transaction, so the ledger row commits or rolls back with the schema.
export async function runStatements(
  client: pg.Client,
  statements: string[],
  options: { transactional: boolean; after?: (client: pg.Client) => Promise<void> },
): Promise<void> {
  const lock = `${lockTimeoutMs()}ms`;
  const timeout = `${statementTimeoutMs()}ms`;
  if (options.transactional) {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL lock_timeout = '${lock}'`);
      await client.query(`SET LOCAL statement_timeout = '${timeout}'`);
      await runEach(client, statements);
      if (options.after) await options.after(client);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
    return;
  }
  await client.query(`SET lock_timeout = '${lock}'`);
  await client.query(`SET statement_timeout = '${timeout}'`);
  try {
    await runEach(client, statements);
    if (options.after) await options.after(client);
  } finally {
    await client.query("RESET lock_timeout").catch(() => {});
    await client.query("RESET statement_timeout").catch(() => {});
  }
}

async function runEach(client: pg.Client, statements: string[]): Promise<void> {
  for (let i = 0; i < statements.length; i += 1) {
    try {
      await client.query(statements[i]);
    } catch (error) {
      const failure = (error instanceof Error ? error : new Error(String(error))) as StatementError;
      failure.statementIndex = i;
      throw failure;
    }
  }
}

function run(command: string, args: string[], cwd: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
    child.on("error", (error) => resolve({ code: 1, output: error.message }));
  });
}
