import { createServer } from "node:http";
import process from "node:process";

// Change VERSION to tell two deployments apart. The guide (docs/agents/INSTALL.md) and its test rely on this line.
const VERSION = "v1";
const port = Number(process.env.PORT ?? 3000);

createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
  } else if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" }).end(`hello from sample-app ${VERSION}\n`);
  } else {
    res.writeHead(404).end();
  }
}).listen(port, "0.0.0.0", () => process.stdout.write(`sample-app ${VERSION} listening on 0.0.0.0:${port}\n`));
