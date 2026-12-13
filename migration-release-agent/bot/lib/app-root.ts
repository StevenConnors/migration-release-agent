import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { LegacyContract } from "./classify.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const agentRoot = path.resolve(here, "../..");
// A checkout of appSource.repository at appSource.baseSha; see scripts/app-checkout.ts.
export const appCheckout = path.resolve(here, "../../../.app-checkout");

export function appRoot(): string {
  const fromEnv = process.env.APP_DIR;
  if (fromEnv && existsSync(fromEnv)) return path.resolve(fromEnv);
  return path.resolve(appCheckout, "app");
}

export function fixturesRoot(): string {
  return path.join(agentRoot, "fixtures", "prs");
}

export function adapterDir(name = "invoice-cents"): string {
  return path.join(agentRoot, "adapters", name);
}

function prsDir(root?: string): string {
  if (root) {
    const custom = path.join(root, "prs");
    if (existsSync(custom)) return custom;
  }
  return fixturesRoot();
}

export type Fixture = { name: string; sql: string; file: string };

export function readFixture(name: string, root?: string): Fixture {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error("Fixture name must be lowercase letters, numbers, and hyphens.");
  }
  const file = path.join(prsDir(root), name, "migration.sql");
  if (!existsSync(file)) {
    throw new Error(`No incoming migration at fixtures/prs/${name}/migration.sql`);
  }
  return { name, sql: readFileSync(file, "utf8"), file };
}

export function listFixtures(root?: string): string[] {
  const dir = prsDir(root);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, "migration.sql")))
    .map((entry) => entry.name)
    .sort();
}

export type ReleaseTrainStop = { fixture: string; expect: "deploy" | "refuse" };

export function readReleaseTrain(root?: string): ReleaseTrainStop[] {
  const file = path.join(prsDir(root), "release-train.txt");
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [fixture, expect] = line.split(/\s+/);
      if (expect !== "deploy" && expect !== "refuse") {
        throw new Error(`release-train.txt: "${line}" must end in deploy or refuse.`);
      }
      return { fixture, expect };
    });
}

export type CompatCheck = { name: string; sql: string; params: unknown[] };
export type Legacy = { contract: LegacyContract; checks: CompatCheck[] };

// Uses legacyContract/compatChecks from the app's legacy-queries.mjs when present,
// otherwise falls back to the operator-reviewed contract under adapters/invoice-cents/.
export async function loadLegacy(root = appRoot()): Promise<Legacy> {
  const file = path.join(root, "services", "legacy-queries.mjs");
  if (existsSync(file)) {
    const mod: { legacyContract?: unknown; compatChecks?: unknown } = await import(pathToFileURL(file).href);
    if (mod.legacyContract && typeof mod.legacyContract === "object" && Array.isArray(mod.compatChecks)) {
      return { contract: mod.legacyContract as LegacyContract, checks: mod.compatChecks as CompatCheck[] };
    }
  }
  const fallback = path.join(adapterDir("invoice-cents"), "legacy-contract.mjs");
  const mod: { legacyContract?: unknown; compatChecks?: unknown } = await import(pathToFileURL(fallback).href);
  const contract = mod.legacyContract;
  const checks = mod.compatChecks;
  if (!contract || typeof contract !== "object" || !Array.isArray(checks)) {
    throw new Error("legacy-contract.mjs must export legacyContract and compatChecks.");
  }
  return { contract: contract as LegacyContract, checks: checks as CompatCheck[] };
}
