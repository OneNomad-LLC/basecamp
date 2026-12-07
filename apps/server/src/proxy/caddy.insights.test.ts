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

// Tasks 9.3 and 10.1 against a real Caddy: `/_basecamp/*` is reserved on every address of every app (its own and a custom domain's) whenever the server knows its own
// address, the paths go to the server and everything else still goes to the app. Whether a feature answers there is the server's call (it says 404 while Speed
// Insights is off: apps/server/test/insights.test.ts), so the switch no longer touches Caddy. The "server" here is a stand-in that serves a file at the script's path.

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

describe("the server's reserved paths on a real Caddy", () => {
  it("are on every address of every app, send only /_basecamp/* to the server, and need no switch", async () => {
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

    // With the switch never touched, and for an app that never turns it on.
    for (const host of ["app.test", "preview.test", "shop.test", "other.test"]) {
      expect(await get(host, "/_basecamp/insights/script.js"), host).toEqual({ status: 200, body: "hello-server" });
      expect(await get(host, "/"), host).toEqual({ status: 200, body: "hello-app" }); // everything else is the app's
      expect((await get(host, "/_basecamp/other")).status, host).toBe(404); // the rest of the folder is the server's too (a 404 of its own)
    }
    expect(await getRoute("app.test", opts)).toMatchObject({ upstream, deploymentId: dep.id, server: true });
    expect(await getDomainRoute("shop.test", opts)).toMatchObject({ upstream, deploymentId: dep.id, server: true });

    // The switch is the server's own setting: turning it on and off leaves Caddy as it is.
    const before = await getRoute("app.test", opts);
    for (const enabled of [true, false]) {
      const res = await t.call(routes.insightsSet, { as: owner, params: { project: s.project.slug, app: s.app.slug }, body: { enabled } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ enabled });
      expect(await getRoute("app.test", opts)).toEqual(before);
    }
    expect((await t.db.select().from(appTable).where(eq(appTable.id, s.app.id)))[0]!.insightsEnabled).toBe(false);
  });

  it("keeps the kept previous version of a Next.js app working under the reserved paths", async () => {
    process.env["CAMP_SERVER_DIAL"] = `${names.srv}:8080`;
    await ensureBaseConfig(opts);
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    const route = { hostname: "skew.test", upstream: `${names.app}:8080`, deploymentId: dep.id, previous: { upstream: `${names.app}:8080`, deploymentId: dep.id, skewId: "old1" }, server: true };
    await setRoute(route, opts);
    expect(await getRoute("skew.test", opts)).toEqual(route);
    expect(await get("skew.test", "/_basecamp/insights/script.js")).toEqual({ status: 200, body: "hello-server" });
    expect(await get("skew.test", "/", { "x-deployment-id": "old1" })).toEqual({ status: 200, body: "hello-app" });
    expect(await get("skew.test", "/")).toEqual({ status: 200, body: "hello-app" });
  });

  it("makes no server route, and no gate, when the server does not know its own address", async () => {
    delete process.env["CAMP_SERVER_DIAL"];
    await ensureBaseConfig(opts);
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live" });
    const upstream = `${names.app}:8080`;
    await setRoute({ hostname: "nodial.test", upstream, deploymentId: dep.id, server: true, gate: true }, opts);
    expect(await getRoute("nodial.test", opts)).toEqual({ hostname: "nodial.test", upstream, deploymentId: dep.id });
    expect(await get("nodial.test", "/")).toEqual({ status: 200, body: "hello-app" });
  });
});
