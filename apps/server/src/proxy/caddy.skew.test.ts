import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBaseConfig, getRoute, setDomainRoute, getDomainRoute, setRoute } from "./caddy.ts";

// Skew protection routes (task 5.3) against a real Caddy: which upstream answers a request that carries the previous
// version's id, in the header or in the query, and what happens to an unlabelled asset the current version does not have.
// Same Caddy image as caddy.test.ts: change on purpose, and keep the install script's Caddy image in step.
const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-skew-net-${suffix}`, caddy: `nd-test-skew-caddy-${suffix}`, cur: `nd-test-skew-cur-${suffix}`, old: `nd-test-skew-old-${suffix}` };
const started: Docker.Container[] = [];
let httpPort = 0;
let opts: { adminUrl: string };

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

async function ensureImage(image: string) {
  try {
    await docker.getImage(image).inspect();
  } catch {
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

// fetch cannot set the Host header, and the proxy routes on it.
const get = (hostname: string, path = "/", headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host: hostname, ...headers }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

async function waitFor(fn: () => Promise<unknown>, what: string) {
  let last: unknown;
  for (let i = 0; i < 100; i++) {
    try {
      await fn();
      return;
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
}

async function cleanup() {
  await Promise.allSettled(started.map((c) => c.remove({ force: true })));
  await docker.getNetwork(names.net).remove().catch(() => {});
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    // Each version answers "/" with its own name and has one hashed asset of its own, as two builds do.
    for (const [name, text, file] of [[names.cur, "CURRENT", "new.js"], [names.old, "PREVIOUS", "old.js"]] as const) {
      await run(name, UPSTREAM_IMAGE, `mkdir -p /www/_next/static /www/other && echo ${text} > /www/index.html && echo ${text}-${file} > /www/_next/static/${file} && echo ${text}-${file} > /www/other/${file} && exec httpd -f -p 8080 -h /www`);
    }
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
    await ensureBaseConfig(opts);
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 120_000);
afterAll(cleanup);

const route = (hostname: string) => ({
  hostname, upstream: `${names.cur}:8080`, deploymentId: "dep_2",
  previous: { upstream: `${names.old}:8080`, deploymentId: "dep_1", skewId: "dep_1" },
});

describe("skew protection routes", () => {
  it("sends a request that carries the previous id to the previous version, in the header first and then in the query", async () => {
    await setRoute(route("a.test"), opts);
    expect(await get("a.test")).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("a.test", "/", { "x-deployment-id": "dep_1" })).toEqual({ status: 200, body: "PREVIOUS" });
    expect(await get("a.test", "/?dpl=dep_1")).toEqual({ status: 200, body: "PREVIOUS" });
    // The header is looked at first: it decides even when the query names another id, and the query still works alone.
    expect(await get("a.test", "/?dpl=dep_2", { "x-deployment-id": "dep_1" })).toEqual({ status: 200, body: "PREVIOUS" });
    expect(await get("a.test", "/_next/static/old.js?dpl=dep_1")).toEqual({ status: 200, body: "PREVIOUS-old.js" });
  });

  it("sends the current id, an unknown id and no id to the current version", async () => {
    await setRoute(route("b.test"), opts);
    expect(await get("b.test", "/", { "x-deployment-id": "dep_2" })).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("b.test", "/?dpl=dep_2")).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("b.test", "/", { "x-deployment-id": "dep_zzz" })).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("b.test", "/?dpl=dep_zzz")).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("b.test", "/?dpl=dep_10")).toEqual({ status: 200, body: "CURRENT" }); // only the exact id counts
  });

  it("retries an unlabelled /_next/static/ file the current version answers 404 on the previous version, and nothing else", async () => {
    await setRoute(route("c.test"), opts);
    expect(await get("c.test", "/_next/static/new.js")).toEqual({ status: 200, body: "CURRENT-new.js" });
    expect(await get("c.test", "/_next/static/old.js")).toEqual({ status: 200, body: "PREVIOUS-old.js" });
    expect((await get("c.test", "/_next/static/nowhere.js")).status).toBe(404);
    // Outside /_next/static/ a 404 stays a 404: it is the current version's answer.
    expect((await get("c.test", "/other/old.js")).status).toBe(404);
    expect(await get("c.test", "/other/new.js")).toEqual({ status: 200, body: "CURRENT-new.js" });
  });

  it("reads the route back with its previous version, and a route without one is a plain proxy to the current version", async () => {
    await setRoute(route("d.test"), opts);
    expect(await getRoute("d.test", opts)).toEqual(route("d.test"));
    // The window ends: one write, the matchers are gone and labelled requests go to the current version.
    const plain = { hostname: "d.test", upstream: `${names.cur}:8080`, deploymentId: "dep_2" };
    await setRoute(plain, opts);
    expect(await getRoute("d.test", opts)).toEqual(plain);
    expect(await get("d.test", "/", { "x-deployment-id": "dep_1" })).toEqual({ status: 200, body: "CURRENT" });
    expect(await get("d.test", "/?dpl=dep_1")).toEqual({ status: 200, body: "CURRENT" });
    expect((await get("d.test", "/_next/static/old.js?dpl=dep_1")).status).toBe(404);
    expect((await get("d.test", "/_next/static/old.js")).status).toBe(404);
  });

  it("gives a custom domain's route the same treatment", async () => {
    await setDomainRoute(route("custom.example.test"), opts);
    expect(await getDomainRoute("custom.example.test", opts)).toEqual(route("custom.example.test"));
    expect(await get("custom.example.test", "/", { "x-deployment-id": "dep_1" })).toEqual({ status: 200, body: "PREVIOUS" });
    expect(await get("custom.example.test")).toEqual({ status: 200, body: "CURRENT" });
  });
});
