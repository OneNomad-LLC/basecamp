import { createServer } from "node:http";
import process from "node:process";

const port = Number(process.env.PORT ?? 3000);
const text = (res, body) => res.writeHead(200, { "content-type": "text/plain" }).end(body);

createServer((req, res) => {
  if (req.url === "/plain") text(res, process.env.PLAIN_VAR ?? "");
  else if (req.url === "/secret") text(res, process.env.SECRET_VAR ?? "");
  else if (req.url === "/health" || req.url === "/") text(res, "ok");
  else res.writeHead(404).end();
}).listen(port, "0.0.0.0");
