import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { appRoot } from "./app-root.js";
import { lintMigration, type LintResult } from "./lint.js";

export type BootResult = { ok: boolean; detail: string };

export type DeployResult = {
  deployed: boolean;
  environment: "release" | "prod";
  phase: LintResult["phase"];
  violations: string[];
  reason: string;
  migrationId: string;
  boot: BootResult | null;
  appliedFile: string | null;
};

type CommandResult = { code: number; stdout: string; stderr: string };

export async function deployToRelease(input: {
  sql: string;
  migrationId: string;
  environment: "release" | "prod";
  skipApply: boolean;
}): Promise<DeployResult> {
  const lint = lintMigration(input.sql);
  const base = {
    environment: input.environment,
    phase: lint.phase,
    violations: lint.violations,
    migrationId: input.migrationId,
    boot: null,
    appliedFile: null,
  };

  if (input.environment === "prod") {
    return {
      ...base,
      deployed: false,
      reason: "Prod is closed. This agent deploys expand migrations to release only.",
    };
  }

  if (!lint.deployable) {
    return {
      ...base,
      deployed: false,
      reason: "Release deploy refused. The migration is not expand-only.",
    };
  }

  if (input.skipApply) {
    return {
      ...base,
      deployed: false,
      reason: "Expand accepted. Apply skipped in this session.",
    };
  }

  const root = appRoot();
  const releaseDir = path.join(root, "environments", "release");
  const appliedFile = path.join(releaseDir, "applied", `${input.migrationId}.sql`);
  assertUnderRelease(releaseDir, appliedFile);

  const up = await run("docker", ["compose", "up", "-d", "--wait"], root);
  if (up.code !== 0) {
    return {
      ...base,
      deployed: false,
      reason: "Release database did not start.",
      boot: { ok: false, detail: tail(up.stderr || up.stdout) },
    };
  }

  const ledgerPath = path.join(releaseDir, "ledger.json");
  const ledger = readLedger(ledgerPath);
  if (!ledger.includes(input.migrationId)) {
    const applied = await run(
      "docker",
      ["compose", "exec", "-T", "db", "psql", "-U", "release", "-d", "billing", "-v", "ON_ERROR_STOP=1"],
      root,
      input.sql,
    );
    if (applied.code !== 0) {
      return {
        ...base,
        deployed: false,
        reason: "Release database rejected the migration.",
        boot: { ok: false, detail: tail(applied.stderr || applied.stdout) },
      };
    }
    mkdirSync(path.dirname(appliedFile), { recursive: true });
    writeFileSync(appliedFile, input.sql);
    ledger.push(input.migrationId);
    writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  }

  const boot = await bootRelease(root);
  if (!boot.ok) {
    return {
      ...base,
      deployed: false,
      reason: "Migration was applied, and the release boot failed.",
      boot,
      appliedFile,
    };
  }

  return {
    ...base,
    deployed: true,
    reason: "Expand migration is on release, and billing and invoicing both booted.",
    boot,
    appliedFile,
  };
}

function assertUnderRelease(releaseDir: string, target: string): void {
  const relative = path.relative(releaseDir, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Refusing to write outside the release environment.");
  }
}

async function bootRelease(root: string): Promise<BootResult> {
  const script = path.join(root, "ci", "boot-release.sh");
  const result = await run("sh", [script], root);
  const detail = tail(result.stdout || result.stderr);
  return { ok: result.code === 0, detail };
}

function readLedger(file: string): string[] {
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new Error("Release ledger is not a list of migration ids.");
  }
  return parsed;
}

function run(command: string, args: string[], cwd: string, stdin?: string): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, 180_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (stdin !== undefined) {
      child.stdin.write(stdin);
      child.stdin.end();
    }
  });
}

function tail(text: string): string {
  const lines = text.trim().split("\n");
  return lines.slice(-20).join("\n");
}
