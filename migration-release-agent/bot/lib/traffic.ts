import { fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { appRoot } from "./app-root.js";

export async function withService<T>(
  url: string,
  service: "billing" | "invoicing",
  mode: "legacy" | "dual" | "cents",
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const root = appRoot();
  const child = fork(path.join(root, "services", service, "server.mjs"), {
    cwd: root,
    env: { DATABASE_URL: url, INVOICE_MODE: mode, PORT: "0" },
    execArgv: [],
    stdio: "ignore",
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  try {
    // The child reports its own bound port over IPC. Never probe a shared port.
    const signal = AbortSignal.timeout(5000);
    const [port] = await Promise.race([
      once(child, "message", { signal }),
      closed.then(() => { throw new Error(`${service} exited before listening in ${mode} mode`); }),
    ]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${service} reported an invalid port`);
    }
    const baseUrl = `http://127.0.0.1:${port}`;
    const health = await fetch(`${baseUrl}/health`, { signal });
    if (!health.ok || (await health.json()).service !== service) {
      throw new Error(`${service} failed its health check in ${mode} mode`);
    }
    return await fn(baseUrl);
  } finally {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    await closed;
    clearTimeout(force);
  }
}
