// GET / and /health answer ok. GET /env answers what the deploy put into the environment: the shared variables, the host of DATABASE_URL, whether the flags variables arrived.
// GET /flag?slug=new-checkout&keys=u0,u1 answers { key: value } for each key, read through @onenomad/flags with the string fallback "fallback".
// E2E_FLAGS_VIA="host:port" (optional) connects to that address and keeps CAMP_FLAGS_URL's host as the Host header: a stand-in for DNS where the server's
// address (the test's documentation-range address) cannot be reached from a container. The URL, token, evaluator and refresh are the SDK's own.
import { Buffer } from "node:buffer";
import http from "node:http";
import process from "node:process";
import { URL } from "node:url";
/* global Response */
import { createFlags } from "@onenomad/flags";

const via = process.env.E2E_FLAGS_VIA ? process.env.E2E_FLAGS_VIA.split(":") : null;
const viaFetch = (input, init) => new Promise((done, fail) => {
  const url = new URL(input);
  const req = http.request({ host: via[0], port: Number(via[1]), path: url.pathname + url.search, method: "GET", agent: false, headers: { ...init.headers, host: url.host }, signal: init.signal }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => done(new Response(res.statusCode === 304 ? null : Buffer.concat(chunks), { status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === "string")) })));
  });
  req.on("error", fail);
  req.end();
});
const errors = [];
const flags = createFlags({ ...(via && { fetch: viaFetch }), onError: (e) => errors.push(e.message) });
const json = (res, body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health" || url.pathname === "/") return void res.writeHead(200).end("ok\n");
  if (url.pathname === "/env") {
    const e = process.env;
    return json(res, { GREETING: e.GREETING, LIMIT: e.LIMIT, databaseHost: e.DATABASE_URL ? new URL(e.DATABASE_URL).hostname : null, flagsUrl: Boolean(e.CAMP_FLAGS_URL), flagsToken: Boolean(e.CAMP_FLAGS_TOKEN) });
  }
  if (url.pathname === "/flag") {
    const slug = url.searchParams.get("slug");
    const values = {};
    for (const key of (url.searchParams.get("keys") ?? "").split(",")) values[key] = await flags.get(slug, { userId: key }, "fallback");
    return json(res, { values, errors: errors.slice(-3) });
  }
  res.writeHead(404).end();
}).listen(Number(process.env.PORT ?? 8080), "0.0.0.0");
