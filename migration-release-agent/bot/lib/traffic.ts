import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type pg from "pg";
import { adapterDir, appRoot } from "./app-root.js";
import { connect, databaseName } from "./db.js";
import { cents } from "./money.js";

type Service = "billing" | "invoicing";
type Mode = "legacy" | "dual" | "cents";
export type Modes = Record<Service, Mode>;

async function spawnService(url: string, service: Service, mode: Mode) {
  const isLegacy = mode === "legacy";
  const root = appRoot();
  const adapter = adapterDir("invoice-cents");
  const script = isLegacy
    ? path.join(root, "services", service, "server.mjs")
    : path.join(adapter, "server.mjs");
  const child = fork(script, {
    cwd: isLegacy ? root : adapter,
    env: isLegacy
      ? { DATABASE_URL: url, PORT: "0" }
      : { DATABASE_URL: url, INVOICE_MODE: mode, SERVICE_NAME: service, PORT: "0" },
    execArgv: [],
    stdio: "ignore",
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = async () => {
    child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
    await closed;
    clearTimeout(force);
  };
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
    return { baseUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function withService<T>(
  url: string,
  service: Service,
  mode: Mode,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const instance = await spawnService(url, service, mode);
  try {
    return await fn(instance.baseUrl);
  } finally {
    await instance.stop();
  }
}

const SERVICES = ["billing", "invoicing"] as const;
const PACE_MS = 60;
const CAP = 600;
const LARGE = ["25000000.00", "9999999999.99", "-25000000.00"];
export const isTraffic = (id: string) => id.startsWith("tr-");

// Created with the run so it belongs to the baseline schema fingerprint.
export async function createTrafficLedger(c: pg.Client) {
  await c.query(`CREATE TABLE traffic_ledger (
    seq serial PRIMARY KEY, service text NOT NULL, kind text NOT NULL, invoice text NOT NULL,
    amount text NOT NULL, status text NOT NULL DEFAULT 'sent', sent_at timestamptz DEFAULT now())`);
}

type Journal = { seq: number; service: Service; kind: "create" | "update"; invoice: string; amount: string; status: string };
const applied = (e: Journal) => e.status === "acked" || e.status === "verified";
function lastIndex<T>(list: T[], match: (item: T) => boolean) {
  for (let i = list.length - 1; i >= 0; i--) if (match(list[i])) return i;
  return -1;
}

// Rebuilds acknowledged traffic from the write-ahead journal. A write without
// a response counts only when the database holds its exact amount; otherwise
// parity compares against the last acknowledged value and fails closed.
export async function settleLedger(c: pg.Client) {
  const table = await c.query("SELECT to_regclass('traffic_ledger') AS t");
  if (!table.rows[0].t) throw new Error("This run predates continuous traffic. Start a new review.");
  const entries = (await c.query<Journal>(
    "SELECT seq, service, kind, invoice, amount, status FROM traffic_ledger ORDER BY seq")).rows;
  const groups = new Map<string, Journal[]>();
  for (const e of entries) groups.set(e.invoice, [...groups.get(e.invoice) ?? [], e]);
  const { rows } = await c.query<{ id: string; dollars: string; cents: string | null; expanded: boolean }>(`
    SELECT id, amount_dollars::text AS dollars, to_jsonb(i)->>'amount_cents' AS cents,
           to_jsonb(i) ? 'amount_cents' AS expanded
    FROM invoices i WHERE id = ANY($1)`, [[...groups.keys()]]);
  const stored = new Map(rows.map(r => [r.id, r]));
  const changes: [number, string][] = [];
  const ledger: Record<string, string> = {};
  const owners: Record<string, Service> = {};
  const recovered = { verified: 0, absent: 0 };
  for (const [invoice, list] of groups) {
    const now = stored.get(invoice)?.dollars;
    const last = lastIndex(list, applied);
    for (const e of list.slice(0, Math.max(last, 0))) if (!applied(e) && e.status !== "superseded") changes.push([e.seq, "superseded"]);
    const open = list.slice(last + 1);
    const hit = lastIndex(open, e => e.amount === now);
    let effective = list[last] as Journal | undefined;
    if (hit >= 0) {
      effective = open[hit];
      open.forEach((e, i) => changes.push([e.seq, i === hit ? "verified" : i < hit ? "superseded" : "absent"]));
      recovered.verified++;
    } else if (effective ? now === effective.amount : now === undefined) {
      for (const e of open) if (e.status !== "absent") changes.push([e.seq, "absent"]);
      recovered.absent += open.filter(e => e.status !== "absent").length;
    }
    if (effective) {
      ledger[invoice] = effective.amount;
      owners[invoice] = list[0].service;
    }
  }
  for (const [seq, status] of changes) await c.query("UPDATE traffic_ledger SET status=$2 WHERE seq=$1", [seq, status]);
  let verified = 0, pending = 0, mismatched = 0;
  for (const [invoice, amount] of Object.entries(ledger)) {
    const row = stored.get(invoice);
    if (!row || row.dollars !== amount) mismatched++;
    else if (row.cents === null && row.expanded) pending++;
    else if (row.cents === null || row.cents === cents(amount)) verified++;
    else mismatched++;
  }
  return { ledger, owners, recovered, invoices: Object.keys(ledger).length, verified, pending, mismatched };
}

function random(seed: string) {
  let a = parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const percentile = (sorted: number[], q: number) =>
  sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] * 10) / 10 : 0;
const counts = () => ({ list: 0, create: 0, update: 0 });
type Instance = Awaited<ReturnType<typeof spawnService>> & { mode: Mode; inflight: Set<Promise<void>> };
type Settled = Awaited<ReturnType<typeof settleLedger>>;
export type TrafficStats = ReturnType<Traffic["snapshot"]>;

const active = new Map<string, Traffic>();
export const liveTraffic = (url: string) => active.get(databaseName(url))?.snapshot() ?? null;

// Bounded synthetic users. Each service updates only invoices it created, so a
// mixed legacy/dual window cannot leave stale cents on another writer's rows.
class Traffic {
  private fleet = {} as Record<Service, Instance>;
  private db!: pg.Client;
  private acked = new Map<string, string>();
  private owned: Record<Service, string[]> = { billing: [], invoicing: [] };
  private writing = new Map<string, number>();
  private versions = new Map<string, number>();
  private writes = new Set<Promise<void>>();
  private latencies: number[] = [];
  private failures: string[] = [];
  private gate?: { wait: Promise<void>; open: () => void };
  private waiters: { target: number; resolve: () => void }[] = [];
  private loops: Promise<void>[] = [];
  private stopped = false;
  private done = 0;
  private stats = {
    requests: { billing: counts(), invoicing: counts() },
    errors: 0, writes: 0, credits: 0, large: 0, held: 0, deploys: [] as string[],
  };
  private ledger!: Settled;
  private recovered = { verified: 0, absent: 0 };

  constructor(private url: string, private action: string, private modes: Modes) {}

  async start(c: pg.Client, expected: Record<string, string>, seed: string) {
    this.recovered = (await this.settle(c, expected)).recovered;
    for (const [invoice, service] of Object.entries(this.ledger.owners)) this.owned[service].push(invoice);
    this.db = await connect(this.url);
    try {
      await Promise.all(SERVICES.map(async service => {
        this.fleet[service] = { ...await spawnService(this.url, service, this.modes[service]), mode: this.modes[service], inflight: new Set() };
      }));
    } catch (error) {
      await this.close();
      throw error;
    }
    active.set(databaseName(this.url), this);
    this.loops = SERVICES.map(service => this.loop(service, random(`${seed}:${service}`)));
    Promise.all(this.loops).then(() => this.wake(true), () => this.wake(true));
  }

  private async settle(c: pg.Client, expected: Record<string, string>) {
    this.ledger = await settleLedger(c);
    for (const [invoice, amount] of Object.entries(this.ledger.ledger)) {
      expected[invoice] = amount;
      this.acked.set(invoice, amount);
    }
    return this.ledger;
  }

  private wake(all = false) {
    const ready = this.waiters.filter(w => all || this.done >= w.target);
    this.waiters = this.waiters.filter(w => !ready.includes(w));
    for (const w of ready) w.resolve();
  }

  // Wait for `n` more completed requests, e.g. to keep a new deployment under load.
  soak(n: number) {
    if (this.stopped || this.done >= CAP) return Promise.resolve();
    return new Promise<void>(resolve => this.waiters.push({ target: this.done + n, resolve }));
  }

  // Start the new version, route new requests to it, drain the old process, then stop it.
  async deploy(service: Service, mode: Mode) {
    const old = this.fleet[service];
    if (old.mode === mode) return;
    this.fleet[service] = { ...await spawnService(this.url, service, mode), mode, inflight: new Set() };
    this.modes[service] = mode;
    await Promise.allSettled(old.inflight);
    await old.stop();
    this.stats.deploys.push(`${service} ${old.mode}→${mode}`);
  }

  // Hold new writes (reads continue), settle in-flight ones, merge every
  // acknowledged write into `expected`, then run the exact check.
  async fence<T>(c: pg.Client, expected: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    if (this.stopped) {
      await this.settle(c, expected);
      return fn();
    }
    let open!: () => void;
    this.gate = { wait: new Promise<void>(resolve => { open = resolve; }), open };
    try {
      await Promise.allSettled(this.writes);
      await this.settle(c, expected);
      return await fn();
    } finally {
      this.gate = undefined;
      open();
    }
  }

  async stop(c: pg.Client, expected: Record<string, string>) {
    await this.close();
    await this.settle(c, expected);
    return this.snapshot();
  }

  async close() {
    if (!this.stopped) {
      this.stopped = true;
      this.gate?.open();
      await Promise.allSettled(this.loops);
      await Promise.allSettled(SERVICES.map(s => this.fleet[s]?.stop()));
      await this.db?.end().catch(() => {});
      this.wake(true);
    }
    if (active.get(databaseName(this.url)) === this) active.delete(databaseName(this.url));
  }

  private async loop(service: Service, rand: () => number) {
    while (!this.stopped && this.done < CAP) {
      const r = rand();
      const kind = !this.owned[service].length || r < 0.3 ? "create" : r < 0.55 ? "update" : "list";
      if (kind !== "list" && this.gate) {
        this.stats.held++;
        while (this.gate && !this.stopped) await this.gate.wait;
        if (this.stopped) break;
      }
      const instance = this.fleet[service];
      const task = kind === "list" ? this.read(service, instance) : this.write(service, kind, instance, rand);
      instance.inflight.add(task);
      if (kind !== "list") this.writes.add(task);
      await task;
      instance.inflight.delete(task);
      this.writes.delete(task);
      this.stats.requests[service][kind]++;
      this.done++;
      this.wake();
      await new Promise(resolve => setTimeout(resolve, PACE_MS));
    }
  }

  private fail(message: string) {
    this.stats.errors++;
    if (this.failures.length < 3) this.failures.push(message);
  }

  private amount(rand: () => number) {
    const r = rand();
    if (r < 0.12) return LARGE[Math.floor(rand() * LARGE.length)];
    const value = Math.floor(rand() * 999_999) + 1;
    return `${r < 0.35 ? "-" : ""}${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
  }

  private async timed(fn: () => Promise<Response>) {
    const start = performance.now();
    const response = await fn();
    const body = await response.text();
    this.latencies.push(performance.now() - start);
    return { response, body };
  }

  // Every invoice acknowledged before the read, and not written since, must
  // come back at its exact amount from whichever representation is read.
  private async read(service: Service, instance: Instance) {
    const stable = [...this.acked].filter(([id]) => !this.writing.get(id))
      .map(([id, amount]) => [id, amount, this.versions.get(id) ?? 0] as const);
    try {
      const { response, body } = await this.timed(() =>
        fetch(`${instance.baseUrl}/invoices`, { signal: AbortSignal.timeout(5000) }));
      const source = response.headers.get("x-invoice-source");
      if (response.status !== 200) return this.fail(`${service} list: HTTP ${response.status} ${body}`);
      if (source !== (instance.mode === "cents" ? "cents" : "dollars")) return this.fail(`${service} list: read ${source}`);
      const rows = new Map((JSON.parse(body) as { id: string; amount_dollars: string }[]).map(r => [r.id, r.amount_dollars]));
      const stale = stable.find(([id, amount, v]) => (this.versions.get(id) ?? 0) === v && rows.get(id) !== amount);
      if (stale) this.fail(`${service} list: ${stale[0]} expected ${stale[1]}, got ${rows.get(stale[0]) ?? "nothing"}`);
    } catch (error) {
      this.fail(`${service} list: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async write(service: Service, kind: "create" | "update", instance: Instance, rand: () => number) {
    const owned = this.owned[service];
    const target = kind === "update" ? owned[Math.floor(rand() * owned.length)] : null;
    const amount = this.amount(rand);
    let invoice = target ?? "";
    try {
      const { rows } = await this.db.query<{ seq: number; invoice: string }>(`
        WITH n AS (SELECT nextval(pg_get_serial_sequence('traffic_ledger', 'seq')) AS seq)
        INSERT INTO traffic_ledger (seq, service, kind, invoice, amount)
        SELECT seq, $1::text, $2::text, coalesce($3::text, 'tr-' || lpad(seq::text, greatest(5, length(seq::text)), '0')), $4::text FROM n
        RETURNING seq, invoice`, [service, kind, target, amount]);
      const seq = rows[0].seq;
      invoice = rows[0].invoice;
      this.writing.set(invoice, (this.writing.get(invoice) ?? 0) + 1);
      this.versions.set(invoice, (this.versions.get(invoice) ?? 0) + 1);
      try {
        const { response, body } = await this.timed(() => fetch(`${instance.baseUrl}/invoices${target ? `/${target}` : ""}`, {
          method: target ? "PATCH" : "POST", signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ id: invoice, customer_name: `Traffic ${service}`, amount_dollars: amount }),
        }));
        if (response.status !== (target ? 200 : 201)) return this.fail(`${service} ${kind} ${invoice}: HTTP ${response.status} ${body}`);
        await this.db.query("UPDATE traffic_ledger SET status='acked' WHERE seq=$1", [seq]);
        this.acked.set(invoice, amount);
        if (!target) owned.push(invoice);
        this.stats.writes++;
        if (amount.startsWith("-")) this.stats.credits++;
        if (LARGE.includes(amount)) this.stats.large++;
      } finally {
        this.writing.set(invoice, this.writing.get(invoice)! - 1);
      }
    } catch (error) {
      this.fail(`${service} ${kind} ${invoice || "new"}: ${error instanceof Error ? error.message : error}`);
    }
  }

  snapshot() {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const { requests, errors, writes, credits, large, held, deploys } = this.stats;
    return {
      action: this.action, running: !this.stopped, modes: { ...this.modes }, deploys: [...deploys],
      requests: structuredClone(requests), total: this.done, errors, failures: [...this.failures],
      p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95),
      writes, credits, large, held, recovered: this.recovered,
      invoices: this.ledger.invoices, verified: this.ledger.verified,
      pending: this.ledger.pending, mismatched: this.ledger.mismatched,
    };
  }
}

export async function startTraffic(url: string, c: pg.Client, options: {
  action: string; modes: Modes; seed: string; expected: Record<string, string>;
}) {
  const traffic = new Traffic(url, options.action, { ...options.modes });
  await traffic.start(c, options.expected, options.seed);
  return traffic;
}

export function trafficLine(t: TrafficStats) {
  const p = (s: Service) => Object.values(t.requests[s]).reduce((a, b) => a + b, 0);
  return `traffic: ${t.total} requests (billing ${p("billing")} ${t.modes.billing}, invoicing ${p("invoicing")} ${t.modes.invoicing}) · ` +
    `${t.errors} errors · p50 ${t.p50} ms · p95 ${t.p95} ms · ${t.verified} traffic invoices verified` +
    (t.pending ? ` · ${t.pending} awaiting backfill` : "") + (t.deploys.length ? ` · rolled ${t.deploys.join(", ")}` : "");
}
