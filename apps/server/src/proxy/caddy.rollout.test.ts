import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCESS_LOG_VERSION_KEY, ROLLOUT_COOKIE, ensureAccessLog, ensureBaseConfig, getRoute, setRoute, type Route } from "./caddy.ts";
import { parseLine } from "../metrics/parse.ts";

// Rolling releases (task 10.5) against a real Caddy: a route with two versions splits new visitors by weight, keeps each visitor on the version it first got
// (a cookie), goes back to a plain route in one write, and the access log names the version that answered (even when that version was down).
// Same Caddy image as caddy.skew.test.ts: change on purpose, and keep the install script's Caddy image in step.
const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-roll-net-${suffix}`, caddy: `nd-test-roll-caddy-${suffix}`, cur: `nd-test-roll-new-${suffix}`, old: `nd-test-roll-old-${suffix}` };
const logDir = mkdtempSync(join(tmpdir(), "nd-roll-"));
const logFile = join(logDir, "access.log");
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
const get = (hostname: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string; cookie: string | null }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path: "/", headers: { host: hostname, ...headers }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      const set = (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]!).find((c) => c.startsWith(`${ROLLOUT_COOKIE}=`)) ?? null;
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim(), cookie: set }));
    });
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

async function cleanup() {
  await Promise.allSettled(started.map((c) => c.remove({ force: true })));
  await docker.getNetwork(names.net).remove().catch(() => {});
  rmSync(logDir, { recursive: true, force: true });
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    for (const [name, text] of [[names.cur, "NEW"], [names.old, "OLD"]] as const) await run(name, UPSTREAM_IMAGE, `mkdir -p /www && echo ${text} > /www/index.html && exec httpd -f -p 8080 -h /www`);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { Binds: [`${logDir}:/logs`], PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok || Promise.reject(new Error(`status ${r.status}`))), "Caddy");
    await ensureBaseConfig(opts);
    await ensureAccessLog(opts, { file: "/logs/access.log", skipHosts: [] });
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 180_000);
afterAll(cleanup);

const route = (hostname: string, percent: number, over: Partial<Route> = {}): Route => ({
  hostname, upstream: `${names.cur}:8080`, deploymentId: "dpl_new", rollout: { upstream: `${names.old}:8080`, deploymentId: "dpl_old", percent }, ...over,
});
/** Requests from new visitors: no cookie sent, so the weights decide. */
const fresh = async (host: string, n: number) => {
  const answers = [];
  for (let i = 0; i < n; i++) answers.push(await get(host));
  return answers;
};

describe("a rolling release in a real Caddy", () => {
  it("sends the share of new visitors the stage names to the new version, and the rest to the old one", async () => {
    await setRoute(route("split.test", 30), opts);
    const a = await fresh("split.test", 100);
    const news = a.filter((x) => x.body === "NEW").length;
    expect(a.every((x) => x.status === 200 && (x.body === "NEW" || x.body === "OLD"))).toBe(true);
    expect(news).toBeGreaterThanOrEqual(25);
    expect(news).toBeLessThanOrEqual(35);
    // The next stage: the same route, with more on the new version.
    await setRoute(route("split.test", 90), opts);
    const b = await fresh("split.test", 100);
    expect(b.filter((x) => x.body === "NEW").length).toBeGreaterThanOrEqual(85);
  });

  it("keeps a visitor on the version it first got, for both versions", async () => {
    // The weights are applied in rotation (10 new, then 90 old, and again), so 30 new visitors meet both versions.
    await setRoute(route("sticky.test", 10), opts);
    const first = await fresh("sticky.test", 30);
    const cookies = new Map<string, string>(); // version -> its cookie
    for (const x of first) if (x.cookie) cookies.set(x.body, x.cookie);
    expect([...cookies.keys()].sort()).toEqual(["NEW", "OLD"]);
    for (const [version, cookie] of cookies) {
      const again = await Promise.all(Array.from({ length: 15 }, () => get("sticky.test", { cookie })));
      expect(again.map((x) => x.body), version).toEqual(Array(15).fill(version));
    }
    // A visitor on the new version stays on it when the stage moves on, and one on the old version stays on the old one: that is what the cookie is for.
    await setRoute(route("sticky.test", 90), opts);
    expect((await get("sticky.test", { cookie: cookies.get("OLD")! })).body).toBe("OLD");
    expect((await get("sticky.test", { cookie: cookies.get("NEW")! })).body).toBe("NEW");
  });

  it("reads the release back, and a plain route afterwards sends everyone to the one version", async () => {
    await setRoute(route("back.test", 20), opts);
    expect(await getRoute("back.test", opts)).toEqual(route("back.test", 20));
    const old = (await get("back.test")).cookie;
    const plain: Route = { hostname: "back.test", upstream: `${names.old}:8080`, deploymentId: "dpl_old" };
    await setRoute(plain, opts);
    expect(await getRoute("back.test", opts)).toEqual(plain);
    expect((await fresh("back.test", 10)).every((x) => x.body === "OLD" && x.cookie === null)).toBe(true);
    expect(old === null || old.startsWith(ROLLOUT_COOKIE)).toBe(true);
  });

  it("names the upstream that answered in the access log, a version that is down included", async () => {
    // The new version does not exist (its container is gone): the requests it was given are 502, and the log says it was the one.
    await setRoute(route("log.test", 10, { upstream: "nothing-listens-here:8080" }), opts);
    for (let i = 0; i < 20; i++) await get("log.test");
    const read = () => readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => ({ raw: JSON.parse(l) as Record<string, unknown>, line: parseLine(l) })).filter((x) => x.line?.host === "log.test");
    await waitFor(() => expect(read()).toHaveLength(20), "the log lines");
    const lines = read();
    expect(lines.every((x) => typeof x.raw[ACCESS_LOG_VERSION_KEY] === "string")).toBe(true);
    const down = lines.filter((x) => x.raw[ACCESS_LOG_VERSION_KEY] === "nothing-listens-here:8080");
    const up = lines.filter((x) => x.raw[ACCESS_LOG_VERSION_KEY] === `${names.old}:8080`);
    expect(down.length + up.length).toBe(20);
    expect(down.length).toBeGreaterThan(0);
    expect(up.length).toBeGreaterThan(0);
    expect(down.every((x) => x.line!.status === 502)).toBe(true);
    expect(up.every((x) => x.line!.status === 200)).toBe(true);
  });
});
