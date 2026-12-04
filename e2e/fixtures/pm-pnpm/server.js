import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import process from "node:process";
import { URL } from "node:url";
import ms from "ms";

// Answers with the user agent of the package manager that ran the build (npm_config_user_agent) and a value from its one dependency.
const builtBy = readFileSync(new URL("./built-by.txt", import.meta.url), "utf8");
createServer((req, res) => {
  if (req.url === "/health") res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  else if (req.url === "/") res.writeHead(200, { "content-type": "text/plain" }).end(`${builtBy}
ms ${ms(60_000)}`);
  else res.writeHead(404).end();
}).listen(Number(process.env.PORT ?? 3000), "0.0.0.0");
