import http from "node:http";
import { queryInvoices } from "../query.mjs";

const port = Number(process.env.PORT ?? 4182);

http.createServer(async (req, res) => {
  if (req.url !== "/health") {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    const body = await queryInvoices();
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(body);
  } catch (error) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(error instanceof Error ? error.message : String(error));
  }
}).listen(port);
