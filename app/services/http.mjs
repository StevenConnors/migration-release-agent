import http from "node:http";
import pg from "pg";
import * as legacy from "./legacy-queries.mjs";

const mode = process.env.INVOICE_MODE ?? "legacy";
if (!["legacy", "dual", "cents"].includes(mode)) {
  throw new Error("INVOICE_MODE must be legacy, dual, or cents");
}
const writer = mode === "legacy" ? legacy : await import("./amounts.mjs");
const source = mode === "cents" ? "cents" : "dollars";
const { listInvoices } = source === "cents" ? writer : legacy;

export function startService(name, defaultPort) {
  const pool = new pg.Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgres://release:release@127.0.0.1:54329/billing",
    max: 2,
  });
  const port = Number(process.env.PORT ?? defaultPort);

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") {
        await pool.query("SELECT 1");
        return send(res, 200, { service: name, ok: true });
      }
      if (req.method === "GET" && req.url === "/invoices") {
        const { rows } = await pool.query(listInvoices);
        res.setHeader("x-invoice-source", source);
        if (source === "cents" && rows.some((row) => row.amount_dollars === null)) {
          return send(res, 500, { error: "missing amount_cents" });
        }
        return send(res, 200, rows);
      }
      const patch = req.method === "PATCH" && /^\/invoices\/([^/?]+)$/.exec(req.url);
      if (patch || (req.method === "POST" && req.url === "/invoices")) {
        const body = await readJson(req);
        // Let PostgreSQL parse legacy numeric text (including exponents).
        // numeric(12,2) accepts NaN, but it cannot be represented as cents.
        const amount = body?.amount_dollars;
        if (patch ? !isDecimal(amount) : !isPostAmount(amount)) {
          return send(res, 400, { error: "invalid amount_dollars" });
        }
        if (patch) {
          const id = decodeURIComponent(patch[1]);
          const { rowCount } = await pool.query(writer.updateAmount, [id, body.amount_dollars]);
          if (!rowCount) return send(res, 404, { error: "invoice not found" });
          return send(res, 200, { id });
        }
        await pool.query(writer.insertInvoice, [
          body.id,
          body.customer_name,
          body.amount_dollars,
          body.tax_exempt ?? false,
        ]);
        return send(res, 201, { id: body.id });
      }
      send(res, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof URIError || ["22003", "22P02"].includes(error.code)) {
        return send(res, 400, { error: "invalid request or amount out of range" });
      }
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    const boundPort = server.address().port;
    console.log(`${name} listening on ${boundPort}`);
    process.send?.(boundPort);
  });

  const stop = () => {
    server.close();
    pool.end().finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.once("disconnect", stop);
}

function isDecimal(amount) {
  return typeof amount === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(amount);
}

function isPostAmount(amount) {
  return Number.isFinite(amount) || (typeof amount === "string" && !/nan|inf/i.test(amount));
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}
