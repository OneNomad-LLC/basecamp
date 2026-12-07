import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { createServer } from "node:net";
import type { PeerCertificate } from "node:tls";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBaseConfig, getDomainRoute, getRoute, listDomainRoutes, listRoutes, removeDomainRoute, setDomainRoute, setRoute, type TlsMode } from "./caddy.ts";

// Custom domains' routes (task 2.5) against a real Caddy: served in IP mode over plain HTTP, kept by domain mode's base configuration
// and given a certificate of their own there (Caddy's own test authority: no DNS, no outside traffic), swapped in place, removed.

const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";
const DOMAIN = "nd-test.example";
const tls: TlsMode = { domain: DOMAIN, issuer: "internal" };
const CUSTOM = "shop.customer.test";

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-domnet-${suffix}`, caddy: `nd-test-domcaddy-${suffix}`, a: `nd-test-domup-a-${suffix}`, b: `nd-test-domup-b-${suffix}` };
const started: Docker.Container[] = [];
let opts: { adminUrl: string };
let httpPort = 0;
let httpsPort = 0;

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

const plain = (host: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, headers: { host }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

const https = (host: string) =>
  new Promise<{ status: number; body: string; cert: PeerCertificate }>((resolve, reject) => {
    const req = requestTls({ host: "127.0.0.1", port: httpsPort, servername: host, headers: { host }, rejectUnauthorized: false, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim(), cert: (res.socket as import("node:tls").TLSSocket).getPeerCertificate() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

async function waitFor<T>(fn: () => Promise<T>, what: string, tries = 150): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  httpsPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    for (const [name, text] of [[names.a, "A"], [names.b, "B"]] as const) {
      await run(name, UPSTREAM_IMAGE, `mkdir /www && echo ${text} > /www/index.html && exec httpd -f -p 8080 -h /www`);
    }
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {}, "443/tcp": {} },
      HostConfig: {
        PortBindings: {
          "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }],
          "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }],
          "443/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpsPort) }],
        },
      },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
  } catch (e) {
    await cleanup();
    throw e;
  }
});

async function cleanup() {
  await Promise.allSettled(started.map((c) => c.remove({ force: true })));
  await docker.getNetwork(names.net).remove().catch(() => {});
}
afterAll(cleanup);

const route = (hostname: string, upstream: string, deploymentId = "dep_1") => ({ hostname, upstream: `${upstream}:8080`, deploymentId });

describe("a custom domain's route", () => {
  it("in IP mode serves over plain HTTP, is swapped in place, and is a kind of its own beside the app's routes", async () => {
    await ensureBaseConfig(opts);
    await setDomainRoute(route(CUSTOM, names.a), opts);
    expect(await waitFor(() => plain(CUSTOM).then((r) => (r.body === "A" ? r : Promise.reject(new Error(r.body)))), "the route")).toMatchObject({ status: 200 });
    await setDomainRoute(route(CUSTOM, names.b, "dep_2"), opts);
    expect(await plain(CUSTOM)).toEqual({ status: 200, body: "B" });
    expect(await getDomainRoute(CUSTOM, opts)).toEqual(route(CUSTOM, names.b, "dep_2"));

    // The app's own repairs (list, reap, repoint) never see it, and an app route of the same name is a different route.
    expect(await listRoutes(opts)).toEqual([]);
    expect((await listDomainRoutes(opts)).map((r) => r.hostname)).toEqual([CUSTOM]);
    expect(await getRoute(CUSTOM, opts)).toBeNull();
    await setRoute(route("auto.test", names.a), opts);
    expect((await listDomainRoutes(opts)).map((r) => r.hostname)).toEqual([CUSTOM]);
    await setDomainRoute(route(CUSTOM, names.b, "dep_2"), opts); // twice: still one
    expect(await listDomainRoutes(opts)).toHaveLength(1);
  });

  it("in domain mode survives the base configuration (which drops app routes outside the domain) and gets a certificate of its own", async () => {
    await ensureBaseConfig(opts, tls);
    expect(await getRoute("auto.test", opts)).toBeNull(); // not under the domain: gone
    expect(await getDomainRoute(CUSTOM, opts)).not.toBeNull(); // a custom domain is outside it by design: kept
    await setRoute({ hostname: `web.${DOMAIN}`, upstream: `${names.a}:8080`, deploymentId: "dep_9" }, opts);
    const custom = await waitFor(() => https(CUSTOM).then((a) => (a.status === 200 ? a : Promise.reject(new Error(`status ${a.status}`)))), "the certificate for the custom domain");
    expect(custom.body).toBe("B");
    expect(custom.cert.subjectaltname).toContain(`DNS:${CUSTOM}`);
    const own = await waitFor(() => https(`web.${DOMAIN}`).then((a) => (a.status === 200 ? a : Promise.reject(new Error("not yet")))), "the app's certificate");
    expect(own.cert.serialNumber).not.toBe(custom.cert.serialNumber);
    // Again: nothing is dropped and the certificate is the same one.
    await ensureBaseConfig(opts, tls);
    expect((await https(CUSTOM)).cert.serialNumber).toBe(custom.cert.serialNumber);
  });

  it("stops answering when removed, and removing it again is fine", async () => {
    await removeDomainRoute(CUSTOM, opts);
    await removeDomainRoute(CUSTOM, opts);
    expect(await getDomainRoute(CUSTOM, opts)).toBeNull();
    await expect(https(CUSTOM)).rejects.toThrow();
  });
});

// A redirect domain (task 11.1): Caddy answers it itself, so the app is never reached, and the path and query go along.
const WWW = "www.customer.test";
const APEX = "customer.test";
const redirectRoute = (hostname: string, to: string, status = 308) => ({ hostname, upstream: "", deploymentId: "", redirect: { to, status } });
const get = (host: string, path: string) =>
  new Promise<{ status: number; location: string | undefined; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: body.trim() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

describe("a redirect domain's route", () => {
  it("answers www with a 308 to the apex keeping the path and query, while the apex serves the app", async () => {
    await ensureBaseConfig(opts);
    await setDomainRoute(route(APEX, names.a), opts);
    await setDomainRoute(redirectRoute(WWW, APEX), opts);
    const moved = await waitFor(() => get(WWW, "/docs/page?a=1&b=two").then((r) => (r.status === 308 ? r : Promise.reject(new Error(String(r.status))))), "the redirect");
    expect(moved.location).toBe(`http://${APEX}/docs/page?a=1&b=two`);
    expect(await get(APEX, "/")).toMatchObject({ status: 200, body: "A", location: undefined });
    expect((await get(WWW, "/")).location).toBe(`http://${APEX}/`);
  });

  it("is read back, listed beside the serving routes, and takes the status it was given", async () => {
    await setDomainRoute(redirectRoute(WWW, APEX, 301), opts);
    expect(await getDomainRoute(WWW, opts)).toEqual(redirectRoute(WWW, APEX, 301));
    expect((await get(WWW, "/x")).status).toBe(301);
    expect((await listDomainRoutes(opts)).map((r) => r.hostname).sort()).toEqual([APEX, WWW]);
  });

  it("swaps with a serving route in place, both ways", async () => {
    await setDomainRoute(route(WWW, names.b), opts);
    expect(await get(WWW, "/")).toMatchObject({ status: 200, body: "B" });
    expect(await getDomainRoute(WWW, opts)).toEqual(route(WWW, names.b));
    await setDomainRoute(redirectRoute(WWW, APEX, 302), opts);
    expect((await get(WWW, "/")).status).toBe(302);
    await removeDomainRoute(WWW, opts);
    await removeDomainRoute(APEX, opts);
    expect(await listDomainRoutes(opts)).toEqual([]);
  });
});
