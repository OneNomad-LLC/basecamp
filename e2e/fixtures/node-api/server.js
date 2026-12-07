import { createServer } from "node:http";
import process from "node:process";

const port = Number(process.env.PORT ?? 3000);

createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  } else if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" }).end("fixture node-api");
  } else {
    res.writeHead(404).end();
  }
}).listen(port, "0.0.0.0");
