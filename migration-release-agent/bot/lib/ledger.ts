import type pg from "pg";
import { databaseExists, ensureServer, recreateFromBaseline, withClient } from "./db.js";

export type LedgerEntry = { id: string; sha256: string; sql: string; appliedAt: string };

const CREATE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    sha256 text NOT NULL,
    sql text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
  )`;

export async function readLedger(client: pg.Client): Promise<LedgerEntry[]> {
  await client.query(CREATE);
  const { rows } = await client.query<{ id: string; sha256: string; sql: string; applied_at: Date }>(
    "SELECT id, sha256, sql, applied_at FROM schema_migrations ORDER BY applied_at, id",
  );
  return rows.map((r) => ({ id: r.id, sha256: r.sha256, sql: r.sql, appliedAt: r.applied_at.toISOString() }));
}

export async function recordMigration(client: pg.Client, id: string, sha: string, sql: string): Promise<void> {
  await client.query("INSERT INTO schema_migrations (id, sha256, sql) VALUES ($1, $2, $3)", [id, sha, sql]);
}

// Starts the server if needed, and creates the release database from the
// baseline when it does not exist yet.
export async function ensureReleaseDatabase(url: string, appRoot: string): Promise<void> {
  await ensureServer(url, appRoot);
  if (!(await databaseExists(url))) await recreateFromBaseline(url, appRoot);
  await withClient(url, async (client) => {
    await client.query(CREATE);
  });
}

export async function resetRelease(url: string, appRoot: string): Promise<void> {
  await ensureServer(url, appRoot);
  await recreateFromBaseline(url, appRoot);
  await withClient(url, async (client) => {
    await client.query(CREATE);
  });
}
