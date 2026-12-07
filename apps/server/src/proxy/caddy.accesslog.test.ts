import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHostResolver, GRACE_MS, startMetricsScheduler } from "../metrics/scheduler.ts";
import { appMetrics } from "../metrics/store.ts";
import { seedDeployable, seedDeployment } from "../../test/deploy-seed.ts";
import { withTestApp } from "../../test/app.ts";
import { ensureAccessLog, ensureBaseConfig, setRoute } from "./caddy.ts";

// Task 9.1 against a real Caddy: it writes the access log the way ensureAccessLog says, the file holds no address, header or query string, and the metrics follower
// counts a known burst exactly. The line format in src/metrics/fixtures/ came from this same configuration.

const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with caddy.test.ts and install/compose.yml
const UPSTREAM_IMAGE = "busybox:1.36";

const t = withTestApp();
const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-net-${suffix}`, caddy: `nd-test-caddy-${suffix}`, up: `nd-test-up-${suffix}` };
const started: Docker.Container[] = [];
const logDir = mkdtempSync(join(tmpdir(), "nd-accesslog-"));
const logFile = join(logDir, "access.log");
let adminUrl = "";
let httpPort = 0;
let opts: { adminUrl: string };

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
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

// fetch cannot set the Host header, and the proxy routes on it.
const get = (hostname: string, path: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host: hostname, ...headers }, agent: false }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

async function waitFor(fn: () => Promise<unknown> | unknown, what: string) {
  let last: unknown;
  for (let i = 0; i < 100; i++) {
    try { await fn(); return; } catch (e) { last = e; await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`timed out waiting for ${what}: ${String(last)}`);
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    await run(names.up, UPSTREAM_IMAGE, "mkdir /www && echo hello > /www/index.html && exec httpd -f -p 8080 -h /www");
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      // Root, as in production, but with this process's group: Caddy writes the log 0640, and on Linux the test must read it.
      ...(process.getgid ? { User: `0:${process.getgid()}` } : {}),
      HostConfig: {
        Binds: [`${logDir}:/logs`],
        PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] },
      },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 180_000);

async function cleanup() {
  await Promise.allSettled(started.map((c) => c.remove({ force: true })));
  await docker.getNetwork(names.net).remove().catch(() => {});
  rmSync(logDir, { recursive: true, force: true });
}
afterAll(cleanup);

const fileLines = () => { try { return readFileSync(logFile, "utf8").split("\n").filter(Boolean); } catch { return []; } };

describe("the access log of a real Caddy", () => {
  it("is written for apps and not for the server's own address, holds no address, header or query string, and is counted exactly", async () => {
    await ensureBaseConfig(opts);
    await ensureAccessLog(opts, { file: "/logs/access.log", skipHosts: ["dash.test"] });
    await ensureAccessLog(opts, { file: "/logs/access.log", skipHosts: ["dash.test"] }); // again: nothing to change
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    await setRoute({ hostname: "app.test", upstream: `${names.up}:8080`, deploymentId: dep.id }, opts);
    await setRoute({ hostname: "dash.test", upstream: `${names.up}:8080`, deploymentId: dep.id }, opts);
    await setRoute({ hostname: "dead.test", upstream: "nothing-listens-here:8080", deploymentId: dep.id }, opts);

    const secret = "tok_SECRET_1234";
    const visitor = { "user-agent": "TestBrowser/9.9 (private visitor)", cookie: "session=SECRET_COOKIE", authorization: "Bearer SECRET_BEARER" };
    const statuses: number[] = [];
    for (let i = 0; i < 40; i++) statuses.push(await get("app.test", `/?token=${secret}&i=${i}`, visitor));
    for (let i = 0; i < 7; i++) statuses.push(await get("app.test", `/missing/${1000 + i}?email=a@b.c`, visitor));
    for (let i = 0; i < 3; i++) statuses.push(await get("dead.test", "/dead", visitor));
    await get("dash.test", "/", visitor); // the server's own address: no line
    expect(statuses.filter((x) => x === 200)).toHaveLength(40);
    expect(statuses.filter((x) => x === 404)).toHaveLength(7);
    expect(statuses.filter((x) => x === 502)).toHaveLength(3);

    await waitFor(() => expect(fileLines()).toHaveLength(50), "the log lines");
    const text = readFileSync(logFile, "utf8");
    for (const never of [secret, "SECRET_COOKIE", "SECRET_BEARER", "TestBrowser", "a@b.c", "remote_ip", "client_ip", "remote_port", "dash.test", "?"]) expect(text, never).not.toContain(never);

    const clock = { at: Date.now() + 2 * 60_000 + GRACE_MS };
    const f = startMetricsScheduler({ db: t.db, clock: () => new Date(clock.at), file: logFile, resolve: createHostResolver(t.db, opts), holder: "test", manual: true });
    await f.tick();
    await f.stop();
    const m = await appMetrics(t.db, s.app.id, "production", "1h", new Date(clock.at));
    expect(m.totals).toMatchObject({ requests: 50, status2xx: 40, status4xx: 7, status5xx: 3 });
    expect(m.routes.map((r) => [r.route, r.requests]).sort()).toEqual([["/", 40], ["/dead", 3], ["/missing/:id", 7]]);
    expect(m.routes.find((r) => r.route === "/dead")!.status5xx).toBe(3);
    expect(m.totals.bytesOut).toBeGreaterThan(40 * 5);
    expect(m.totals.p95Ms).toBeGreaterThan(0);
    expect(m.totals.p50Ms).toBeLessThan(500); // the 3 slow ones are the dead upstream (Caddy waits for its name to fail)
  });
});
