import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { createServer } from "node:net";
import type { PeerCertificate } from "node:tls";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBaseConfig, getRoute, listRoutes, removeRoute, setRoute, type TlsMode } from "./caddy.ts";

// Caddy's configuration in domain mode (task 1.49), against a real Caddy with its own test authority (`internal`): no DNS, no
// outside traffic. What a public authority does differently is listed in docs/agents/INSTALL.md section 3.

const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";
const DOMAIN = "nd-test.example";
const tls: TlsMode = { domain: DOMAIN, issuer: "internal" };

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-tlsnet-${suffix}`, caddy: `nd-test-tlscaddy-${suffix}`, up: `nd-test-tlsup-${suffix}` };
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

/** A request over HTTPS to Caddy's published port, with `host` as the server name and the Host header; what certificate came back. */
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

const plain = (host: string, path = "/") =>
  new Promise<{ status: number; location?: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host }, agent: false }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, ...(res.headers.location ? { location: res.headers.location } : {}) });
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
    await run(names.up, UPSTREAM_IMAGE, "mkdir /www && echo UP > /www/index.html && exec httpd -f -p 8080 -h /www");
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

const route = (label: string, id = "dep_1") => ({ hostname: `${label}.${DOMAIN}`, upstream: `${names.up}:8080`, deploymentId: id });
const dnsNames = (c: PeerCertificate) => c.subjectaltname ?? "";

describe("caddy in domain mode", () => {
  it("starts in IP mode, then becomes domain mode: the route outside the domain goes, and the others get a certificate", async () => {
    await ensureBaseConfig(opts);
    await setRoute({ hostname: "web-proj.203-0-113-9.sslip.io", upstream: `${names.up}:8080`, deploymentId: "dep_old" }, opts);
    expect((await plain("web-proj.203-0-113-9.sslip.io")).status).toBe(200);

    await ensureBaseConfig(opts, tls);
    // A name that is not under the domain is never left on a listener that asks authorities for certificates.
    expect(await getRoute("web-proj.203-0-113-9.sslip.io", opts)).toBeNull();
    await setRoute(route("web-proj"), opts);
    const answer = await waitFor(() => https(`web-proj.${DOMAIN}`).then((a) => (a.status === 200 ? a : Promise.reject(new Error(`status ${a.status}`)))), "the certificate for web-proj");
    expect(answer.body).toBe("UP");
    expect(dnsNames(answer.cert)).toContain(`DNS:web-proj.${DOMAIN}`);
  });

  it("redirects plain HTTP for a host it serves to HTTPS, and answers nothing else on port 80", async () => {
    const r = await plain(`web-proj.${DOMAIN}`, "/a?b=1");
    expect(r.status).toBe(308);
    expect(r.location).toMatch(new RegExp(`^https://web-proj\\.${DOMAIN.replace(".", "\\.")}(:\\d+)?/a\\?b=1$`));
    const other = await plain("unknown.example");
    // Caddy redirects any name on port 80 to the same name over https (a name it has no certificate for then fails there); it serves nothing.
    expect([308, 404]).toContain(other.status);
  });

  it("gives each new address its own certificate, and a name it has no route for none", async () => {
    await setRoute(route("second"), opts);
    const a = await waitFor(() => https(`second.${DOMAIN}`).then((x) => (x.status === 200 ? x : Promise.reject(new Error("not yet")))), "the second certificate");
    const first = await https(`web-proj.${DOMAIN}`);
    expect(dnsNames(a.cert)).toContain(`DNS:second.${DOMAIN}`);
    expect(dnsNames(a.cert)).not.toContain("web-proj");
    expect(a.cert.serialNumber).not.toBe(first.cert.serialNumber);
    await expect(https(`nobody.${DOMAIN}`)).rejects.toThrow();
  });

  it("is idempotent: ensureBaseConfig again keeps the routes and the same certificate", async () => {
    const before = await https(`web-proj.${DOMAIN}`);
    await ensureBaseConfig(opts, tls);
    await ensureBaseConfig(opts, tls);
    expect((await listRoutes(opts)).map((r) => r.hostname).sort()).toEqual([`second.${DOMAIN}`, `web-proj.${DOMAIN}`].sort());
    const after = await https(`web-proj.${DOMAIN}`);
    expect(after.status).toBe(200);
    expect(after.cert.serialNumber).toBe(before.cert.serialNumber);
  });

  it("swaps a route in place, and a removed route stops answering", async () => {
    await setRoute(route("web-proj", "dep_2"), opts);
    expect((await getRoute(`web-proj.${DOMAIN}`, opts))?.deploymentId).toBe("dep_2");
    expect((await https(`web-proj.${DOMAIN}`)).status).toBe(200);
    await removeRoute(`second.${DOMAIN}`, opts);
    await expect(https(`second.${DOMAIN}`)).rejects.toThrow();
  });

  it("goes back to IP mode: port 80 serves the routes again, and nothing asks for certificates", async () => {
    await removeRoute(`web-proj.${DOMAIN}`, opts);
    await ensureBaseConfig(opts);
    await setRoute({ hostname: "again.test", upstream: `${names.up}:8080`, deploymentId: "dep_3" }, opts);
    const r = await waitFor(() => plain("again.test").then((x) => (x.status === 200 ? x : Promise.reject(new Error(`status ${x.status}`)))), "port 80 in IP mode");
    expect(r.status).toBe(200);
    await ensureBaseConfig(opts); // twice: nothing to delete the second time
  });
});
