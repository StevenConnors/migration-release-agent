import http from "node:http";
import pg from "pg";
import { insertInvoice, listInvoices } from "./legacy-queries.mjs";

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
        return send(res, 200, rows);
      }
      if (req.method === "POST" && req.url === "/invoices") {
        const body = await readJson(req);
        await pool.query(insertInvoice, [
          body.id,
          body.customer_name,
          body.amount_dollars,
          body.tax_exempt ?? false,
        ]);
        return send(res, 201, { id: body.id });
      }
      send(res, 404, { error: "not found" });
    } catch (error) {
      send(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`${name} listening on ${port}`);
  });

  const stop = () => {
    server.close();
    pool.end().finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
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
