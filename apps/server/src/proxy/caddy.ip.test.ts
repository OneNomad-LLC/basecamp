import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { createServer } from "node:net";
import type { PeerCertificate } from "node:tls";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureBaseConfig, removeRoute, setIpRedirect, setRoute, type TlsMode } from "./caddy.ts";
import { hasCertificate, httpsReady, setHttpsReady, sweepCertificates, waitForCertificate } from "./certs.ts";

// IP mode with HTTPS (task 2.13) against a real Caddy with its own test authority (`internal`): no DNS, no outside traffic. What
// Let's Encrypt does differently (the short-lived profile, the real chain) is in the spike and in the check on a real server.

const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";
const IP = "203.0.113.9"; // not this machine's: the test reaches Caddy through its published port, as a client behind Docker's port publishing does
const APP = "web-proj.203-0-113-9.sslip.io";
const tls: TlsMode = { ip: IP, issuer: "internal" };

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-ipnet-${suffix}`, caddy: `nd-test-ipcaddy-${suffix}`, up: `nd-test-ipup-${suffix}` };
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

/** An HTTPS request to Caddy's published port. With a name it is also the server name; without one (an address) no server name is sent, as a browser does. */
const https = (host: string, sni = !/^\d/.test(host)) =>
  new Promise<{ status: number; body: string; cert: PeerCertificate }>((resolve, reject) => {
    const req = requestTls({ host: "127.0.0.1", port: httpsPort, ...(sni ? { servername: host } : {}), headers: { host }, rejectUnauthorized: false, agent: false }, (res) => {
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

const ok = (host: string, sni?: boolean) => waitFor(() => https(host, sni).then((a) => (a.status === 200 ? a : Promise.reject(new Error(`status ${a.status}`)))), `a certificate for ${host}`);
const route = (hostname: string, id = "dep_1") => ({ hostname, upstream: `${names.up}:8080`, deploymentId: id });
const admin = (path: string) => fetch(`${opts.adminUrl}${path}`, { headers: { origin: opts.adminUrl } });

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
    await waitFor(() => admin("/config/").then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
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

describe("caddy in IP mode with HTTPS", () => {
  it("serves the server's own address over https with no server name sent, and the same route over http", async () => {
    await ensureBaseConfig(opts, tls);
    await setRoute(route(IP), opts);
    const a = await ok(IP);
    expect(a.body).toBe("UP");
    expect(a.cert.subjectaltname).toContain(`IP Address:${IP}`);
    // No redirect yet: the address redirects only once it is known to have a certificate (setIpRedirect).
    expect((await plain(IP)).status).toBe(200);
  });

  it("gives an app's sslip.io name its own certificate, and keeps answering it over http with no redirect", async () => {
    await setRoute(route(APP), opts);
    const a = await ok(APP);
    expect(a.cert.subjectaltname).toContain(`DNS:${APP}`);
    expect(a.cert.subjectaltname).not.toContain(IP);
    expect((await plain(APP)).status).toBe(200);
    // A name with no route has no certificate.
    await expect(https("nobody.203-0-113-9.sslip.io")).rejects.toThrow();
  });

  it("redirects http on the address to https only while asked to, and never an app's name", async () => {
    await setIpRedirect(IP, true, opts);
    await setIpRedirect(IP, true, opts); // twice: nothing to add the second time
    const r = await plain(IP, "/a?b=1");
    expect(r.status).toBe(308);
    expect(r.location).toBe(`https://${IP}/a?b=1`);
    expect((await plain(APP)).status).toBe(200);
    expect((await https(IP, false)).status).toBe(200); // the redirect route is for http only
    await setIpRedirect(IP, false, opts);
    await setIpRedirect(IP, false, opts);
    expect((await plain(IP)).status).toBe(200);
  });

  it("sees which names have a certificate, and redirects the address once it has one", async () => {
    const httpsUrl = `https://127.0.0.1:${httpsPort}`;
    expect(await hasCertificate(httpsUrl, IP, false)).toBe(true);
    expect(await hasCertificate(httpsUrl, APP, false)).toBe(true);
    expect(await hasCertificate(httpsUrl, "nobody.203-0-113-9.sslip.io", false)).toBe(false);
    expect(await hasCertificate(httpsUrl, APP, true)).toBe(false); // the test authority's chain is no public root's
    await sweepCertificates({ caddy: opts, httpsUrl, ip: IP, trusted: false });
    expect(httpsReady(IP)).toBe(true);
    expect(httpsReady(APP)).toBe(true);
    expect((await plain(IP)).status).toBe(308);
    // The deploy's wait: true as soon as the certificate is there, and it records it; false when the time is up.
    setHttpsReady(APP, false);
    expect(await waitForCertificate({ httpsUrl, host: APP, trusted: false, waitMs: 5000 })).toBe(true);
    expect(httpsReady(APP)).toBe(true);
    expect(await waitForCertificate({ httpsUrl, host: "nobody.203-0-113-9.sslip.io", trusted: false, waitMs: 1 })).toBe(false);
    await removeRoute(APP, opts);
    await sweepCertificates({ caddy: opts, httpsUrl, ip: IP, trusted: false });
    expect(httpsReady(APP)).toBe(false);
  });

  it("is idempotent: ensureBaseConfig again keeps the address's certificate", async () => {
    const before = await https(IP);
    await ensureBaseConfig(opts, tls);
    await ensureBaseConfig(opts, tls);
    const after = await https(IP);
    expect(after.status).toBe(200);
    expect(after.cert.serialNumber).toBe(before.cert.serialNumber);
  });

  it("falls back to plain http: the redirect, the certificates' policy and the connection policy go, and port 80 serves the routes", async () => {
    await ensureBaseConfig(opts);
    expect((await admin("/config/apps/tls").then((r) => r.text())).trim()).toBe("null");
    expect((await admin("/config/apps/http/servers/nd/tls_connection_policies").then((r) => r.text())).trim()).toBe("null");
    expect((await admin("/id/nd-http-redirect")).status).toBe(404);
    expect((await plain(IP)).status).toBe(200);
    await ensureBaseConfig(opts); // twice: nothing to delete the second time
  });
});
