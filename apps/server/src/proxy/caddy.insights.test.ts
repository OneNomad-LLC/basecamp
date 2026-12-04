import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import Docker from "dockerode";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import { app as appTable } from "../db/schema.ts";
import { seedDeployable, seedDeployment } from "../../test/deploy-seed.ts";
import { withTestApp } from "../../test/app.ts";
import { ensureBaseConfig, getDomainRoute, getRoute, setDomainRoute, setRoute } from "./caddy.ts";

// Task 9.3 against a real Caddy: the switch puts `/_basecamp/insights/*` on every address of the app (its own and a custom domain's), the paths go to the server
// and everything else still goes to the app, a route that is not the app's is left alone, and the switch off takes the path away again. The "server" here is a
// stand-in that serves a file at the script's path.

const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with caddy.test.ts and install/compose.yml
const UPSTREAM_IMAGE = "busybox:1.36";

const t = withTestApp();
const docker = new Docker();
const suffix = randomBytes(4).toString("hex");
const names = { net: `nd-test-net-${suffix}`, caddy: `nd-test-caddy-${suffix}`, app: `nd-test-app-${suffix}`, srv: `nd-test-srv-${suffix}` };
const started: Docker.Container[] = [];
let adminUrl = "";
let httpPort = 0;
let opts: { adminUrl: string };
const originalDial = process.env["CAMP_SERVER_DIAL"];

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
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host: hostname, ...headers }, agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += String(c)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim() }));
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

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  opts = { adminUrl };
  try {
    await Promise.all([ensureImage(CADDY_IMAGE), ensureImage(UPSTREAM_IMAGE)]);
    await docker.createNetwork({ Name: names.net });
    await run(names.app, UPSTREAM_IMAGE, "mkdir /www && echo hello-app > /www/index.html && exec httpd -f -p 8080 -h /www");
    await run(names.srv, UPSTREAM_IMAGE, "mkdir -p /www/_basecamp/insights && echo hello-server > /www/_basecamp/insights/script.js && exec httpd -f -p 8080 -h /www");
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await run(names.caddy, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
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
}
afterAll(cleanup);
afterEach(() => { if (originalDial === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = originalDial; });

describe("the Speed Insights route on a real Caddy", () => {
  it("is on every address of the app while the switch is on, sends only its own path to the server, and goes away with the switch", async () => {
    process.env["CAMP_SERVER_DIAL"] = `${names.srv}:8080`;
    t.deps.config.caddyAdminUrl = adminUrl;
    await ensureBaseConfig(opts);
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "other", appSlug: "other" });
    const otherDep = await seedDeployment(t.db, other, owner.userId, { status: "live" });
    const upstream = `${names.app}:8080`;
    await setRoute({ hostname: "app.test", upstream, deploymentId: dep.id }, opts);
    await setRoute({ hostname: "preview.test", upstream, deploymentId: dep.id }, opts);
    await setDomainRoute({ hostname: "shop.test", upstream, deploymentId: dep.id }, opts);
    await setRoute({ hostname: "other.test", upstream, deploymentId: otherDep.id }, opts);

    // Off: the path belongs to the app, which has nothing there.
    expect((await get("app.test", "/_basecamp/insights/script.js")).status).toBe(404);

    const set = (enabled: boolean) => t.call(routes.insightsSet, { as: owner, params: { project: s.project.slug, app: s.app.slug }, body: { enabled } });
    const on = await set(true);
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toMatchObject({ enabled: true });

    for (const host of ["app.test", "preview.test", "shop.test"]) {
      expect(await get(host, "/_basecamp/insights/script.js"), host).toEqual({ status: 200, body: "hello-server" });
      expect(await get(host, "/"), host).toEqual({ status: 200, body: "hello-app" }); // everything else is the app's
      expect((await get(host, "/_basecamp/other")).status, host).toBe(404); // and so is the rest of that folder
    }
    expect(await getRoute("app.test", opts)).toMatchObject({ upstream, deploymentId: dep.id, insights: true });
    expect(await getDomainRoute("shop.test", opts)).toMatchObject({ upstream, deploymentId: dep.id, insights: true });
    // Another app's address is not touched.
    expect((await get("other.test", "/_basecamp/insights/script.js")).status).toBe(404);
    expect((await getRoute("other.test", opts))!.insights).toBeUndefined();

    // Again: nothing to change, nothing breaks.
    expect((await set(true)).statusCode).toBe(200);
    expect((await get("app.test", "/_basecamp/insights/script.js")).body).toBe("hello-server");

    const off = await set(false);
    expect(off.json()).toMatchObject({ enabled: false });
    for (const host of ["app.test", "preview.test", "shop.test"]) expect((await get(host, "/_basecamp/insights/script.js")).status, host).toBe(404);
    expect((await getRoute("app.test", opts))!.insights).toBeUndefined();
    expect((await t.db.select().from(appTable).where(eq(appTable.id, s.app.id)))[0]!.insightsEnabled).toBe(false);
  });

  it("keeps the kept previous version of a Next.js app working under the insights route", async () => {
    process.env["CAMP_SERVER_DIAL"] = `${names.srv}:8080`;
    await ensureBaseConfig(opts);
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    const route = { hostname: "skew.test", upstream: `${names.app}:8080`, deploymentId: dep.id, previous: { upstream: `${names.app}:8080`, deploymentId: dep.id, skewId: "old1" }, insights: true };
    await setRoute(route, opts);
    expect(await getRoute("skew.test", opts)).toEqual(route);
    expect(await get("skew.test", "/_basecamp/insights/script.js")).toEqual({ status: 200, body: "hello-server" });
    expect(await get("skew.test", "/", { "x-deployment-id": "old1" })).toEqual({ status: 200, body: "hello-app" });
    expect(await get("skew.test", "/")).toEqual({ status: 200, body: "hello-app" });
  });

  it("makes no insights route when the server does not know its own address", async () => {
    delete process.env["CAMP_SERVER_DIAL"];
    await ensureBaseConfig(opts);
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    await setRoute({ hostname: "nodial.test", upstream: `${names.app}:8080`, deploymentId: dep.id, insights: true }, opts);
    expect((await getRoute("nodial.test", opts))!.insights).toBeUndefined();
    expect(await get("nodial.test", "/")).toEqual({ status: 200, body: "hello-app" });
  });
});
