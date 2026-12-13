import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type pg from "pg";
import type { CompatCheck } from "./app-root.js";

// Runs every statement the release app uses inside a transaction that is
// rolled back. Returns one line per statement that fails.
export async function runCompatChecks(client: pg.Client, checks: CompatCheck[]): Promise<string[]> {
  const failures: string[] = [];
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '2s'");
    for (const check of checks) {
      await client.query("SAVEPOINT compat");
      try {
        await client.query(check.sql, check.params);
        await client.query("RELEASE SAVEPOINT compat");
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT compat");
        failures.push(`${check.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
  return failures;
}

export type BootResult = { ok: boolean; detail: string };

const SERVICES = [
  { name: "billing", script: "services/billing/server.mjs" },
  { name: "invoicing", script: "services/invoicing/server.mjs" },
];

// Starts both released services against `databaseUrl` and reads /invoices from each.
export async function bootServices(appRoot: string, databaseUrl: string): Promise<BootResult> {
  if (!existsSync(path.join(appRoot, "node_modules", "pg"))) {
    return { ok: false, detail: "App dependencies are missing. Run npm ci in app/." };
  }
  const children: ChildProcess[] = [];
  const lines: string[] = [];
  try {
    for (const service of SERVICES) {
      const port = await freePort();
      const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), DATABASE_URL: databaseUrl };
      delete env.INVOICE_MODE;
      const child = spawn(process.execPath, [path.join(appRoot, service.script)], {
        cwd: appRoot,
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      children.push(child);

      const health = await poll(`http://127.0.0.1:${port}/health`);
      if (!health) return { ok: false, detail: `${service.name} did not become healthy. ${stderr.trim()}`.trim() };
      const response = await fetch(`http://127.0.0.1:${port}/invoices`);
      const body: unknown = await response.json();
      if (!response.ok || !Array.isArray(body)) {
        return { ok: false, detail: `${service.name} GET /invoices failed: ${JSON.stringify(body)}` };
      }
      lines.push(`${service.name} served ${body.length} invoices`);
    }
    return { ok: true, detail: lines.join("; ") };
  } finally {
    for (const child of children) child.kill("SIGTERM");
  }
}

async function poll(url: string): Promise<boolean> {
  for (let i = 0; i < 40; i += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 125));
  }
  return false;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}
