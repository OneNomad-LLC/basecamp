import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";
import { URL } from "node:url";

// For e2e/phase-10.test.ts (rolling releases and log drains). version.txt is written next to this file by the test: "/" answers it, and "/work" answers 500 when it
// contains "bad" (a version that breaks under load) and 200 otherwise. "/health" is always 200. Every other request is logged, so a drain has runtime lines.
const port = Number(process.env.PORT ?? 3000);
const version = readFileSync(new URL("./version.txt", import.meta.url), "utf8").trim();

createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/health") return void res.writeHead(200).end("ok");
  process.stdout.write(`served ${req.method} ${path} as ${version}\n`);
  if (path === "/") res.writeHead(200, { "content-type": "text/plain" }).end(version);
  else if (path === "/work") res.writeHead(version.includes("bad") ? 500 : 200, { "content-type": "text/plain" }).end(version);
  else res.writeHead(404, { "content-type": "text/plain" }).end("not found");
}).listen(port, "0.0.0.0");
