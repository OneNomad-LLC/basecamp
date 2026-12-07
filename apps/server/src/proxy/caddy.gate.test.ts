import { randomBytes } from "node:crypto";
import { Agent, request, type IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer } from "node:net";
import cookie from "@fastify/cookie";
import Docker from "dockerode";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countryDb } from "../../test/mmdb.ts";
import type { Db } from "../db/client.ts";
import { registerGateEndpoint } from "../gate/endpoint.ts";
import { createGate } from "../gate/gate.ts";
import { deriveGateSecret } from "../gate/index.ts";
import { PASS, type GateCheck, type GateInput, type GateResult } from "../gate/types.ts";
import { openCountryLookup } from "../geo/country.ts";
import { ensureBaseConfig, getRoute, setGateSecret, setRoute } from "./caddy.ts";

// Task 10.1 against a real Caddy: a gated host's requests are sent through the server's gate first and an ungated host's go straight to the app; the gate's 403, 429 and
// redirect reach the visitor with their headers and body; the visitor's address is the one Caddy saw, whatever the visitor sends; the reserved folder is never gated; and a
// gate that cannot answer never lets the request through. The gate is the real endpoint and dispatcher with a check of the test's own, listening on this machine, which Caddy
// reaches as host.docker.internal. The last test measures what a pass costs.

const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with caddy.test.ts and install/compose.yml
const UPSTREAM_IMAGE = "busybox:1.36";

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-net-${suffix}`, caddy: `nd-test-caddy-${suffix}`, app: `nd-test-app-${suffix}` };
const started: Docker.Container[] = [];
const key = randomBytes(32);
const originalDial = process.env["CAMP_SERVER_DIAL"];
let adminUrl = "";
let httpPort = 0;
let opts: { adminUrl: string };
let gateServer: FastifyInstance;
let gatePort = 0;
let tmp = "";

/** What the gate was asked, newest last. */
const asked: GateInput[] = [];
let askedAboutBasecamp = 0;
/** What the test's check answers for a path. */
const check: GateCheck = {
  name: "test",
  load: async () => new Set(["app"]),
  applies: (host) => host === "gated.test",
  check: (i): GateResult => {
    asked.push(i);
    if (i.path === "/boom") throw new Error("a check that crashes");
    if (i.path === "/forbidden") return { pass: false, status: 403, headers: { "x-gate-reason": "denied", "content-type": "text/html" }, body: "<p>no entry</p>" };
    if (i.path === "/slow-down") return { pass: false, status: 429, headers: { "retry-after": "30" }, body: "too many" };
    if (i.path === "/sign-in") return { pass: false, status: 302, headers: { location: "https://dashboard.test/login?back=" + encodeURIComponent(i.url), "set-cookie": "visitor=1; Path=/; HttpOnly" } };
    if (i.method === "POST") return { pass: false, status: 403, body: "no posts" };
    return PASS;
  },
};

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createTcpServer();
  s.once("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

async function ensureImage(image: string) {
  try { await docker.getImage(image).inspect(); } catch {
    const stream = await docker.pull(image);
    await new Promise((res, rej) => docker.modem.followProgress(stream, (e) => (e ? rej(e) : res(null))));
  }
}

async function run(name: string, image: string, cmd: string, extra: Docker.ContainerCreateOptions = {}) {
  const c = await docker.createContainer({ name, Image: image, Cmd: ["sh", "-c", cmd], ...extra, HostConfig: { NetworkMode: names.net, ...extra.HostConfig } });
  started.push(c);
  await c.start();
  return c;
}

type Answer = { status: number; body: string; headers: IncomingHttpHeaders };
const agent = new Agent({ keepAlive: true, maxSockets: 1 });
// fetch cannot set the Host header, and the proxy routes on it.
const get = (hostname: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: string; keepAlive?: boolean } = {}) =>
  new Promise<Answer>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, method: o.method ?? "GET", headers: { host: hostname, ...o.headers }, agent: o.keepAlive ? agent : false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += String(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim(), headers: res.headers }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end(o.body);
  });

async function waitFor(fn: () => Promise<unknown> | unknown, what: string) {
  let last: unknown;
  for (let i = 0; i < 100; i++) {
    try { await fn(); return; } catch (e) { last = e; await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
}

async function cleanup() {
  await gateServer?.close().catch(() => {});
  agent.destroy();
  await Promise.allSettled(started.map((c) => c.remove({ force: true })));
  await docker.getNetwork(names.net).remove().catch(() => {});
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  gatePort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  tmp = mkdtempSync(join(tmpdir(), "nd-gate-"));
  // Every IPv4 address is in one of two countries, so whatever address Caddy sees (Docker's gateway) has one.
  writeFileSync(join(tmp, "c.mmdb"), countryDb({ "0.0.0.0/1": "AA", "128.0.0.0/1": "BB" }));

  gateServer = Fastify();
  await gateServer.register(cookie);
  registerGateEndpoint(gateServer, { key, gate: createGate({ db: {} as Db, checks: [check], country: openCountryLookup(join(tmp, "c.mmdb")) }) });
  // Stands in for the server's reserved folder, which Caddy sends there without asking the gate.
  gateServer.get("/_basecamp/hello", async () => { askedAboutBasecamp++; return "hello-server"; });
  await gateServer.listen({ port: gatePort, host: "0.0.0.0" });

  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    // /cgi-bin/h.sh answers with the probe header the app was given.
    await run(names.app, UPSTREAM_IMAGE, "mkdir -p /www/forbidden /www/cgi-bin && printf '#!/bin/sh\\necho Content-type: text/plain\\necho\\necho \"probe=[$HTTP_X_BASECAMP_PROBE]\"\\n' > /www/cgi-bin/h.sh && chmod +x /www/cgi-bin/h.sh && echo hello-app > /www/index.html && echo hello-forbidden > /www/forbidden/index.html && exec httpd -f -p 8080 -h /www");
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { ExtraHosts: ["host.docker.internal:host-gateway"], PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
    process.env["CAMP_SERVER_DIAL"] = `host.docker.internal:${gatePort}`;
    setGateSecret(deriveGateSecret(key));
    await ensureBaseConfig(opts);
    const upstream = `${names.app}:8080`;
    await setRoute({ hostname: "gated.test", upstream, deploymentId: "dep-1", gate: true }, opts);
    await setRoute({ hostname: "plain.test", upstream, deploymentId: "dep-2" }, opts);
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 180_000);

afterAll(async () => {
  setGateSecret(undefined);
  if (originalDial === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = originalDial;
  await cleanup();
});

const last = () => asked[asked.length - 1]!;

describe("the gate on a real Caddy", () => {
  it("puts the gate on the gated host's route only, and says so when the route is read back", async () => {
    expect(await getRoute("gated.test", opts)).toMatchObject({ server: true, gate: true });
    expect((await getRoute("plain.test", opts))!.gate).toBeUndefined();
  });

  it("sends a gated host's request through the gate with what Caddy saw, and serves the app when the gate passes", async () => {
    asked.length = 0;
    const res = await get("gated.test", "/?x=1&y=2", { headers: { "user-agent": "agent-007", cookie: "a=1; b=two" } });
    expect(res).toMatchObject({ status: 200, body: "hello-app" });
    expect(asked).toHaveLength(1);
    expect(last()).toMatchObject({ host: "gated.test", method: "GET", path: "/", url: "/?x=1&y=2", scheme: "http", userAgent: "agent-007", cookies: { a: "1", b: "two" } });
    expect(last().clientIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(["AA", "BB"]).toContain(last().country);
  });

  it("never gives the app the probe header, whoever sent it", async () => {
    expect((await get("gated.test", "/cgi-bin/h.sh", { headers: { "x-other": "kept" } })).body).toBe("probe=[]");
    expect((await get("gated.test", "/cgi-bin/h.sh", { headers: { "x-basecamp-probe": "from-a-visitor" } })).body).toBe("probe=[]");
  });

  it("does not ask the gate about an ungated host", async () => {
    asked.length = 0;
    expect(await get("plain.test", "/forbidden")).toMatchObject({ status: 302 }); // the app's own answer for a folder (busybox adds the slash); the gate would have said 403
    expect((await get("plain.test", "/forbidden/")).body).toBe("hello-forbidden");
    expect(asked).toHaveLength(0);
  });

  it("serves the gate's 403, 429 and redirect to the visitor, with their headers and body, and never the app", async () => {
    const denied = await get("gated.test", "/forbidden");
    expect(denied).toMatchObject({ status: 403, body: "<p>no entry</p>" });
    expect(denied.headers["x-gate-reason"]).toBe("denied");
    expect(denied.headers["content-type"]).toBe("text/html");
    expect(denied.headers["strict-transport-security"]).toBeUndefined();

    const limited = await get("gated.test", "/slow-down");
    expect(limited).toMatchObject({ status: 429, body: "too many" });
    expect(limited.headers["retry-after"]).toBe("30");

    const sign = await get("gated.test", "/sign-in?next=%2Fa");
    expect(sign.status).toBe(302);
    expect(sign.headers["location"]).toBe(`https://dashboard.test/login?back=${encodeURIComponent("/sign-in?next=%2Fa")}`);
    expect(sign.headers["set-cookie"]).toEqual(["visitor=1; Path=/; HttpOnly"]);
  });

  it("tells the gate the method of a request that has a body, and answers for it", async () => {
    asked.length = 0;
    const res = await get("gated.test", "/upload", { method: "POST", body: "x".repeat(10_000), headers: { "content-type": "text/plain" } });
    expect(res).toMatchObject({ status: 403, body: "no posts" });
    expect(last().method).toBe("POST");
  });

  it("uses the address Caddy saw, not one the visitor sends, and answers nobody who asks without Caddy's secret", async () => {
    asked.length = 0;
    await get("gated.test", "/", { headers: { "x-basecamp-client-ip": "6.6.6.6", "x-forwarded-for": "7.7.7.7", "x-basecamp-gate": "guess", "x-forwarded-host": "plain.test", "x-forwarded-uri": "/forbidden" } });
    expect(last().clientIp).not.toBe("6.6.6.6");
    expect(last().clientIp).not.toBe("7.7.7.7");
    expect(last()).toMatchObject({ host: "gated.test", path: "/" });
    // Asking the gate directly, through the reserved folder, gets nothing: the secret is Caddy's alone.
    const direct = await get("gated.test", "/_basecamp/gate", { headers: { "x-basecamp-gate": "guess", "x-basecamp-client-ip": "6.6.6.6", "x-forwarded-host": "gated.test", "x-forwarded-uri": "/forbidden" } });
    expect(direct.status).toBe(404);
  });

  it("never gates the server's reserved folder, even where the gate would deny", async () => {
    asked.length = 0;
    expect(await get("gated.test", "/_basecamp/hello")).toMatchObject({ status: 200, body: "hello-server" });
    expect(asked).toHaveLength(0);
    expect(askedAboutBasecamp).toBeGreaterThan(0);
  });

  it("fails closed: a check that crashes gives the visitor an error, not the app", async () => {
    const res = await get("gated.test", "/boom");
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("hello-app");
  });

  it("takes the gate off a route when it is written without it, and the app is served as before", async () => {
    await setRoute({ hostname: "toggle.test", upstream: `${names.app}:8080`, deploymentId: "dep-3", gate: true }, opts);
    asked.length = 0;
    // The test's check only applies to gated.test, so toggle.test passes the gate but is still asked.
    expect((await get("toggle.test", "/forbidden/")).body).toBe("hello-forbidden");
    await setRoute({ hostname: "toggle.test", upstream: `${names.app}:8080`, deploymentId: "dep-3" }, opts);
    const before = asked.length;
    expect((await get("toggle.test", "/forbidden/")).body).toBe("hello-forbidden");
    expect(asked.length).toBe(before);
  });

  it("measures what a pass costs", async () => {
    const N = 400;
    const time = async (host: string) => {
      for (let i = 0; i < 50; i++) await get(host, "/", { keepAlive: true });
      const ms: number[] = [];
      for (let i = 0; i < N; i++) { const t0 = performance.now(); await get(host, "/", { keepAlive: true }); ms.push(performance.now() - t0); }
      ms.sort((a, b) => a - b);
      return { p50: ms[Math.floor(N * 0.5)]!, p95: ms[Math.floor(N * 0.95)]!, mean: ms.reduce((a, b) => a + b, 0) / N };
    };
    // Alternate the two a few times so drift in the machine's load falls on both.
    const rounds: { plain: Awaited<ReturnType<typeof time>>; gated: Awaited<ReturnType<typeof time>> }[] = [];
    for (let i = 0; i < 3; i++) rounds.push({ plain: await time("plain.test"), gated: await time("gated.test") });
    const med = (f: (r: (typeof rounds)[number]) => number) => rounds.map(f).sort((a, b) => a - b)[1]!;
    const extra = { p50: med((r) => r.gated.p50 - r.plain.p50), p95: med((r) => r.gated.p95 - r.plain.p95), mean: med((r) => r.gated.mean - r.plain.mean) };
    console.log(`GATE PASS LATENCY (ms, median of 3 rounds of ${N} requests): plain p50 ${med((r) => r.plain.p50).toFixed(2)} p95 ${med((r) => r.plain.p95).toFixed(2)}; gated p50 ${med((r) => r.gated.p50).toFixed(2)} p95 ${med((r) => r.gated.p95).toFixed(2)}; added p50 ${extra.p50.toFixed(2)} p95 ${extra.p95.toFixed(2)} mean ${extra.mean.toFixed(2)}`);
    expect(extra.p50).toBeLessThan(25); // a loose bound: the number is the finding (docs/measurements.md), this only catches a gate that has gone wrong
  }, 120_000);
});
