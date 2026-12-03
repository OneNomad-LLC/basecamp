import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApiException } from "@nomad-deploy/schema/errors";
import { ensureBaseConfig, getRoute, listRoutes, removeRoute, setRoute } from "./caddy.ts";

// Pinned: change on purpose, and keep the install script's Caddy image in step.
const CADDY_IMAGE = "caddy:2.11.2-alpine";
const UPSTREAM_IMAGE = "busybox:1.36";

const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-net-${suffix}`, caddy: `nd-test-caddy-${suffix}`, a: `nd-test-up-a-${suffix}`, b: `nd-test-up-b-${suffix}` };
const started: Docker.Container[] = [];
let adminUrl = "";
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
  const c = await docker.createContainer({
    name,
    Image: image,
    Cmd: ["sh", "-c", cmd],
    ...extra,
    HostConfig: { NetworkMode: names.net, ...extra.HostConfig },
  });
  started.push(c);
  await c.start();
  return c;
}

// fetch cannot set the Host header, and the proxy routes on it.
const get = (hostname: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, headers: { host: hostname }, agent: false }, (res) => {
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

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    for (const [name, text] of [[names.a, "A"], [names.b, "B"]] as const) {
      await run(name, UPSTREAM_IMAGE, `mkdir /www && echo ${text} > /www/index.html && exec httpd -f -p 8080 -h /www`);
    }
    // The admin API listens on all interfaces inside the container only so Docker can publish it
    // on 127.0.0.1; it is not published anywhere else.
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: {
        PortBindings: {
          "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }],
          "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }],
        },
      },
    });
    await waitFor(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then(async (r) => r.ok || Promise.reject(new Error(`status ${r.status}`+" "+(await r.text())))), "Caddy");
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

const up = (name: string) => `${name}:8080`;

describe("caddy routes", () => {
  it("serves a route after ensureBaseConfig, and ensureBaseConfig twice keeps it", async () => {
    await ensureBaseConfig(opts);
    await setRoute({ hostname: "one.test", upstream: up(names.a), deploymentId: "dep_1" }, opts);
    expect(await get("one.test")).toEqual({ status: 200, body: "A" });
    await ensureBaseConfig(opts);
    expect(await getRoute("one.test", opts)).toEqual({ hostname: "one.test", upstream: up(names.a), deploymentId: "dep_1" });
    expect(await get("one.test")).toEqual({ status: 200, body: "A" });
  });

  it("setting the same route twice leaves one route", async () => {
    const route = { hostname: "twice.test", upstream: up(names.a), deploymentId: "dep_2" };
    await setRoute(route, opts);
    await setRoute(route, opts);
    expect((await listRoutes(opts)).filter((r) => r.hostname === "twice.test")).toHaveLength(1);
  });

  it("replaces the upstream and deployment, and lists routes for several hostnames", async () => {
    await setRoute({ hostname: "swap.test", upstream: up(names.a), deploymentId: "dep_3" }, opts);
    await setRoute({ hostname: "swap.test", upstream: up(names.b), deploymentId: "dep_4" }, opts);
    expect(await get("swap.test")).toEqual({ status: 200, body: "B" });
    expect(await getRoute("swap.test", opts)).toMatchObject({ upstream: up(names.b), deploymentId: "dep_4" });
    expect((await listRoutes(opts)).map((r) => r.hostname)).toEqual(expect.arrayContaining(["one.test", "swap.test"]));
  });

  it("removes a route, and removing a missing route is fine", async () => {
    await setRoute({ hostname: "gone.test", upstream: up(names.a), deploymentId: "dep_5" }, opts);
    await removeRoute("gone.test", opts);
    await removeRoute("gone.test", opts);
    expect(await getRoute("gone.test", opts)).toBeNull();
    expect((await get("gone.test")).body).not.toBe("A");
  });

  it("switches upstream with no failed request in flight", async () => {
    await setRoute({ hostname: "live.test", upstream: up(names.a), deploymentId: "dep_a" }, opts);
    // The requests come from a container on the same network: through Docker Desktop's published
    // port, connections reset at random, which has nothing to do with Caddy.
    // "bad" is any answer that is not A or B from a 200: a missing route, a 502, a wrong body. That
    // is what a route swap must never cause. "neterr" is a connection closed with no answer; see below.
    const hammer = await run(
      `nd-test-load-${suffix}`,
      UPSTREAM_IMAGE,
      `end=$(( $(date +%s) + 4 )); ok=0; bad=0; neterr=0
       while [ $(date +%s) -lt $end ]; do
         body=$(wget -S -O- -T 3 --header 'Host: live.test' http://${names.caddy}:80/ 2>/tmp/err)
         if grep -q -e "error getting response" -e "Connection reset by peer" /tmp/err; then neterr=$((neterr+1))
         elif grep -q "HTTP/1.1 200" /tmp/err && { [ "$body" = A ] || [ "$body" = B ]; }; then ok=$((ok+1))
         else bad=$((bad+1)); { echo "BAD body=[$body]"; cat /tmp/err; } >> /tmp/bad; fi
       done; cat /tmp/bad 2>/dev/null; echo ok=$ok bad=$bad neterr=$neterr`,
    );
    let done = false;
    const finished = hammer.wait().then(() => (done = true));
    let switches = 0;
    while (!done) {
      await setRoute({ hostname: "live.test", upstream: up(switches++ % 2 ? names.a : names.b), deploymentId: `dep_${switches}` }, opts);
      await new Promise((r) => setTimeout(r, 100));
    }
    await finished;
    const logs = (await hammer.logs({ stdout: true, stderr: true })).toString();
    const [, ok, bad, neterr] = /ok=(\d+) bad=(\d+) neterr=(\d+)/.exec(logs) ?? [];
    expect(switches).toBeGreaterThan(5);
    expect(Number(ok)).toBeGreaterThan(50);
    expect(bad, logs).toBe("0");
    // Measured: Caddy itself closes about one new connection in a thousand while it reloads, whatever
    // the route change is (even to the same upstream). Visitors on kept-alive connections never see it;
    // a browser retries it. Measured over 12 full-suite runs (~350 requests each, other containers
    // running): 15 closed in 4200, 0 to 4 per run, so 0.4% on average and about 1% at worst. A 1% cap
    // failed on those small counts alone (4 of 378), so the cap is 5%: far from the noise, still
    // catches a reload that closes connections wholesale. A reset at connect counts here too.
    expect(Number(neterr)).toBeLessThanOrEqual(Number(ok) * 0.05);
  });

  it("fails with an ApiException that says what to do when Caddy is unreachable", async () => {
    const err = await ensureBaseConfig({ adminUrl: `http://127.0.0.1:${await freePort()}` }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiException);
    expect(err.error.code).toBe("internal");
    expect(err.error.message).toMatch(/proxy could not/);
    expect(err.error.hint).toMatch(/admin API/);
  });
});
