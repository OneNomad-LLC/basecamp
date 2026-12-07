import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";
import { URL } from "node:url";

// For e2e/phase-9.test.ts. "/" and "/items/<n>" answer 200, "/boom" answers 500 and anything else 404. index.html (the page with the Speed Insights script tag and what
// makes the browser measure LCP, CLS and INP) is written next to this file by the test, from apps/server/test/cdp.ts.
const port = Number(process.env.PORT ?? 3000);
const page = () => readFileSync(new URL("./index.html", import.meta.url), "utf8");

createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (req.method === "GET" && (path === "/" || path.startsWith("/items/") || path.startsWith("/products/"))) res.writeHead(200, { "content-type": "text/html" }).end(page());
  else if (path === "/boom") res.writeHead(500, { "content-type": "text/plain" }).end("boom");
  else if (path === "/health") res.writeHead(200).end("ok");
  else res.writeHead(404, { "content-type": "text/plain" }).end("not found");
}).listen(port, "0.0.0.0");
