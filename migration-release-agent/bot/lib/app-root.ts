import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export function appRoot(): string {
  const fromEnv = process.env.APP_DIR;
  if (fromEnv && existsSync(fromEnv)) return path.resolve(fromEnv);
  return path.resolve(here, "../../../app");
}

export function readFixture(name: string): { name: string; sql: string; file: string } {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error("Fixture name must be lowercase letters, numbers, and hyphens.");
  }
  const file = path.join(appRoot(), "prs", name, "migration.sql");
  if (!existsSync(file)) {
    throw new Error(`No incoming migration at prs/${name}/migration.sql`);
  }
  return { name, sql: readFileSync(file, "utf8"), file };
}

export function migrationId(fixture: string | undefined, sql: string): string {
  if (fixture) return fixture;
  return `adhoc-${createHash("sha256").update(sql).digest("hex").slice(0, 12)}`;
}
