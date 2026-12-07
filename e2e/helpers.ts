import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { docker, until } from "../apps/server/test/stack.ts";

// Small helpers for the end-to-end tests that need what apps/server/test/upgrade.e2e.test.ts has: a loop of requests to an app from inside the
// stack (Docker Desktop's published port closes connections at random, so it is not used for counting), and a "published" server image that dies at start.

const loopScript = `
const http = require("node:http"), fs = require("node:fs");
const { HOST, TARGET, BODY } = JSON.parse(process.env.LOOP);
const n = { ok: 0, bad: 0, closed: 0, samples: [] };
const one = () => new Promise((done) => {
  const r = http.request({ host: TARGET, port: 80, path: "/", headers: { host: HOST }, agent: false, timeout: 8000 }, (x) => {
    const c = []; x.on("data", (d) => c.push(d));
    x.on("end", () => { const b = Buffer.concat(c).toString(); if (x.statusCode === 200 && b === BODY) n.ok++; else { n.bad++; if (n.samples.length < 5) n.samples.push(x.statusCode + " " + b.slice(0, 80)); } done(); });
  });
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.on("error", (e) => { if (e.code === "ECONNRESET" || e.message === "socket hang up") n.closed++; else { n.bad++; if (n.samples.length < 5) n.samples.push(e.code || e.message); } done(); });
  r.end();
});
(async () => { while (!fs.existsSync("/tmp/stop")) { await one(); await new Promise((r) => setTimeout(r, 20)); } console.log(JSON.stringify(n)); })();
`;
export type Tally = { ok: number; bad: number; closed: number; samples: string[] };
let loops = 0;

/** Starts requests to `host` (an app's address) through Caddy from the stack's client container (on the apps network, running `node`). The returned function stops the loop and gives the tally. */
export function startRequestLoop(names: { client: string; caddy: string }, host: string, body: string): () => Promise<Tally> {
  const out = `/tmp/loop-${++loops}.out`;
  docker(["exec", names.client, "rm", "-f", "/tmp/stop"]);
  docker(["exec", "-i", names.client, "sh", "-c", "cat > /tmp/loop.js"], loopScript);
  const started = docker(["exec", "-d", "-e", `LOOP=${JSON.stringify({ HOST: host, TARGET: names.caddy, BODY: body })}`, names.client, "sh", "-c", `node /tmp/loop.js > ${out} 2>&1`]);
  if (started.status !== 0) throw new Error(`could not start the request loop: ${started.stderr}`);
  return async () => {
    docker(["exec", names.client, "touch", "/tmp/stop"]);
    const text = await until("the request loop to report", 60, () => docker(["exec", names.client, "cat", out]).stdout.trim());
    return JSON.parse(text.split("\n").at(-1)!) as Tally;
  };
}

/** One GET per path to `host` through Caddy from the client container, one after the other on a fresh connection each; the status of each, in order ("error: ..." where no answer came). */
export function sendRequests(names: { client: string; caddy: string }, host: string, paths: string[]): string[] {
  const script = `const http = require("node:http"); const { HOST, TARGET, PATHS } = JSON.parse(process.env.SEND);
(async () => { const out = []; for (const p of PATHS) out.push(await new Promise((done) => { const r = http.request({ host: TARGET, port: 80, path: p, headers: { host: HOST }, agent: false, timeout: 8000 }, (x) => { x.resume(); x.on("end", () => done(String(x.statusCode))); }); r.on("error", (e) => done("error: " + (e.code || e.message))); r.on("timeout", () => r.destroy(new Error("timeout"))); r.end(); })); console.log(JSON.stringify(out)); })();`;
  const r = docker(["exec", "-e", `SEND=${JSON.stringify({ HOST: host, TARGET: names.caddy, PATHS: paths })}`, names.client, "node", "-e", script]);
  if (r.status !== 0) throw new Error(`could not send the requests: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as string[];
}

export interface Via { status: number; headers: Record<string, string | string[]>; body: string }

/** Requests to `host` through Caddy from the client container, one after the other on a fresh connection each (so the address Caddy sees is the container's). Bodies are text. Where no answer came, `status` is 0 and `body` the error. */
export function fetchVia(names: { client: string; caddy: string }, host: string, items: { path: string; method?: string; headers?: Record<string, string>; body?: string }[]): Via[] {
  const script = `const http = require("node:http"); const { HOST, TARGET, ITEMS } = JSON.parse(process.env.SEND);
(async () => { const out = []; for (const i of ITEMS) out.push(await new Promise((done) => { const r = http.request({ host: TARGET, port: 80, path: i.path, method: i.method || "GET", headers: { ...i.headers, host: HOST }, agent: false, timeout: 15000 }, (x) => { const c = []; x.on("data", (d) => c.push(d)); x.on("end", () => done({ status: x.statusCode, headers: x.headers, body: Buffer.concat(c).toString() })); }); r.on("error", (e) => done({ status: 0, headers: {}, body: e.code || e.message })); r.on("timeout", () => r.destroy(new Error("timeout"))); r.end(i.body); })); console.log(JSON.stringify(out)); })();`;
  const r = docker(["exec", "-e", `SEND=${JSON.stringify({ HOST: host, TARGET: names.caddy, ITEMS: items })}`, names.client, "node", "-e", script]);
  if (r.status !== 0) throw new Error(`could not send the requests: ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Via[];
}

/**
 * A release that is the server image `base` with another start command: it changes the database, then exits, as a failed migration would. It is built here and served by a
 * throwaway registry (`registryName`, on 127.0.0.1:`registryPort`), so an upgrade takes the path of a published image with a version that exists only here. Returns the image reference to pass to `--image`.
 */
export async function publishBrokenRelease(o: { base: string; version: string; dir: string; registryName: string; registryPort: number; localTag: string }): Promise<string> {
  mkdirSync(o.dir, { recursive: true });
  writeFileSync(join(o.dir, "crash.mjs"), [
    `import pg from "pg";`,
    `const c = new pg.Client({ connectionString: process.env.CAMP_DATABASE_URL });`,
    `await c.connect();`,
    `await c.query("create table if not exists upgrade_marker (id int)");`,
    `await c.query("update project set name = name || ' (changed by the broken version)' where name not like '%(changed%'");`,
    `console.error("the new version crashed on purpose after changing the database");`,
    `process.exit(1);`,
  ].join("\n"));
  writeFileSync(join(o.dir, "Dockerfile"), `FROM ${o.base}\nENV CAMP_VERSION=${o.version}\nLABEL com.nomad-deploy.version=${o.version}\nCOPY crash.mjs ./crash.mjs\nCMD ["node", "crash.mjs"]\n`);
  if (docker(["build", "-q", "-t", o.localTag, o.dir]).status !== 0) throw new Error("could not build the broken release");
  if (docker(["run", "-d", "--name", o.registryName, "-p", `127.0.0.1:${o.registryPort}:5000`, "registry:2"]).status !== 0) throw new Error("could not start the registry");
  await until("the registry", 60, async () => (await fetch(`http://127.0.0.1:${o.registryPort}/v2/`).catch(() => null))?.ok);
  const remote = `localhost:${o.registryPort}/basecamp-server:${o.version}`;
  docker(["tag", o.localTag, remote]);
  const pushed = docker(["push", remote]);
  if (pushed.status !== 0) throw new Error(`could not push the broken release: ${pushed.stderr}`);
  docker(["rmi", "--no-prune", remote]);
  return remote;
}

/** A receiver for webhooks on this machine, on every interface. `posts` holds what arrived (the parsed JSON body of each POST). */
export async function startReceiver(): Promise<{ port: number; posts: Record<string, any>[]; close: () => void }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const posts: Record<string, any>[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d));
    req.on("end", () => {
      try { posts.push(JSON.parse(raw)); } catch { posts.push({ unparsed: raw }); }
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "0.0.0.0", ok));
  return { port: (server.address() as { port: number }).port, posts, close: () => { server.closeAllConnections(); server.close(); } };
}
