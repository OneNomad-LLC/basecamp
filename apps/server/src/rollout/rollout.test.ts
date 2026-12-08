import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { app, deployment, environment, project, rollout } from "../db/schema.ts";
import { runDeploy, retireContainers, type DeployContext } from "../deploy/deploy.job.ts";
import { containerName } from "../deploy/names.ts";
import { docker } from "../docker/client.ts";
import { inspectContainer, listContainers, removeContainer } from "../docker/containers.ts";
import { buildImage, ensureImagePulled, removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { routeHostname } from "../proxy/address.ts";
import { ensureBaseConfig, getRoute, removeRoute } from "../proxy/caddy.ts";
import { RolloutManager } from "./manager.ts";
import { caddyRolloutOps } from "./ops.ts";

// Rolling releases (task 10.5) with real Docker, Caddy and Postgres: a production deploy of an app with them on keeps the old version running and splits the route,
// the manager moves it on, finishes it, aborts it or rolls it back, a newer deploy replaces it, and a restart sets the proxy right from the database. An app with
// them off deploys as before. The stage rules are in machine.test.ts, the routes in test/rollouts.test.ts, the weights and the cookie in proxy/caddy.rollout.test.ts.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with proxy/caddy.skew.test.ts and the install script
const BASE = "busybox:1.36";
const t = withTestDb();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-roll-apps-${sfx}`;
const caddyName = `nd-test-roll-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dataDirs: string[] = [];
const appIds: string[] = [];
const extraContainers: string[] = [];
const imageTags: string[] = [];
let adminUrl = "";
let httpPort = 0;
const images = {} as Record<"a" | "b", string>;
const imageOwner = { appId: `app_roll${sfx}` };

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });

async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

interface Seeded { orgId: string; userId: string; appId: string; envId: string; dataDir: string }

async function seedApp(rolling: boolean): Promise<Seeded> {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const proj = await seedProject(t.db, org.id);
  await t.db.update(project).set({ slug: "proj" }).where(eq(project.id, proj.id));
  const appId = newId(idPrefixes.app);
  await t.db.insert(app).values({
    id: appId, organisationId: org.id, projectId: proj.id, serverId: server.id, name: "Web", slug: `web${randomBytes(3).toString("hex")}`, port: 3000, healthCheckPath: "/",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
    rolloutEnabled: rolling, rolloutStages: [{ percent: 30, waitMinutes: 1 }, { percent: 60, waitMinutes: 1 }],
  });
  const envId = newId(idPrefixes.environment);
  await t.db.insert(environment).values({ id: envId, organisationId: org.id, appId, kind: "production" });
  appIds.push(appId);
  const dataDir = await mkdtemp(join(tmpdir(), `nd-roll-${sfx}-`));
  dataDirs.push(dataDir);
  return { orgId: org.id, userId: user.id, appId, envId, dataDir };
}

async function seedDeployment(s: Seeded, image: string) {
  const id = newId(idPrefixes.deployment);
  const at = new Date().toISOString();
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: s.appId, environmentId: s.envId, ref: "ref", image, status: "starting",
    steps: [{ name: "build", status: "succeeded", startedAt: at, finishedAt: at }, ...(["start_container", "health_check", "switch_traffic"] as const).map((name) => ({ name, status: "pending" as const, startedAt: null, finishedAt: null }))],
    configSnapshot: { port: 3000, healthCheckPath: "/", cpuLimit: 0.5, memoryLimitMb: 64, buildSettings: {} },
    actorType: "user", actorUserId: s.userId, startedAt: new Date(),
  });
  return id;
}

const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const releases = (appId: string) => t.db.select().from(rollout).where(eq(rollout.appId, appId));
const ctxFor = (s: Seeded): DeployContext => ({
  db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, graceMs: 300, stopTimeoutSeconds: 2,
  health: { intervalMs: 250, requestTimeoutMs: 2000, startupMs: 4000 }, retention: false, caddyHttpUrl: `http://127.0.0.1:${httpPort}`,
});
const deploy = (s: Seeded, id: string) => runDeploy(ctxFor(s), { payload: { deploymentId: id } }, new AbortController().signal);
const running = async (id: string) => !!(await inspectContainer(containerName(id)))?.running;
const hostOf = async (id: string) => routeHostname(t.db, await row(id));
const manager = () => new RolloutManager({
  db: t.db, clock: () => new Date(), ops: caddyRolloutOps(t.db, { adminUrl }, (appId) => retireContainers(t.db, { appId, stopTimeoutSeconds: 2 })), manual: true, retireGraceMs: 100,
});
/** Moves the clock the stage's wait is measured by: the stage started `minutes` ago. */
const ageStage = (id: string, minutes: number) => t.db.update(rollout).set({ stageStartedAt: new Date(Date.now() - minutes * 60_000) }).where(eq(rollout.id, id));

// fetch cannot set the Host header, and the proxy routes on it.
const get = (hostname: string) =>
  new Promise<string>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path: "/", headers: { host: hostname }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve(`${res.statusCode}:${body.trim()}`));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });
/** New visitors (no cookie): what each of `n` of them is answered. A connection Docker Desktop resets is asked again. */
async function visitors(host: string, n: number): Promise<string[]> {
  const out: string[] = [];
  while (out.length < n) {
    try { out.push(await get(host)); } catch { await sleep(50); }
  }
  return out;
}
const shareOfB = async (host: string, n = 100) => (await visitors(host, n)).filter((x) => x === "200:B").length;

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
    await ensureNetwork(net);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    const c = await docker().createContainer({
      name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`], ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { NetworkMode: net, PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    extraContainers.push(c.id);
    await c.start();
    await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy");
    await ensureBaseConfig({ adminUrl });
    const ctxDir = await mkdtemp(join(tmpdir(), `nd-rollimg-${sfx}-`));
    dataDirs.push(ctxDir);
    for (const key of ["a", "b"] as const) {
      const dir = join(ctxDir, key);
      await mkdir(dir);
      await writeFile(join(dir, "Dockerfile"), `FROM ${BASE}\nRUN mkdir /www && echo ${key.toUpperCase()} > /www/index.html\nCMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`);
      const tag = `nd-test/${sfx}-roll-${key}:1`;
      await buildImage({ contextDir: dir, tag, owner: imageOwner });
      imageTags.push(tag);
      images[key] = tag;
    }
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 180_000);

async function cleanup() {
  for (const appId of appIds) for (const c of await listContainers({ appId }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  await Promise.allSettled(extraContainers.map((id) => docker().getContainer(id).remove({ force: true })));
  for (const tag of imageTags) await removeImage(tag, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dataDirs) await rm(d, { recursive: true, force: true });
}
afterAll(cleanup);
beforeEach(() => t.reset());

/** Version A live, then version B deployed over it: returns both and the app's address. */
async function releaseOfB(rolling = true) {
  const s = await seedApp(rolling);
  const a = await seedDeployment(s, images.a);
  await deploy(s, a);
  const b = await seedDeployment(s, images.b);
  await deploy(s, b);
  return { s, a, b, host: await hostOf(a) };
}

describe("a production deploy of an app with rolling releases on", () => {
  it("keeps the old version running, splits the route by the first stage's share, and finishes by itself: the old version stops, the route is plain", async () => {
    const { s, a, b, host } = await releaseOfB();
    expect((await row(b)).status).toBe("live");
    expect((await row(a)).status).toBe("superseded");
    expect(await running(a)).toBe(true);
    expect(await running(b)).toBe(true);
    const [rel] = await releases(s.appId);
    expect(rel).toMatchObject({ status: "progressing", deploymentId: b, previousDeploymentId: a, stageIndex: 0 });
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: b, rollout: { deploymentId: a, percent: 30 } });
    // Each new visitor is a random draw by weight (30% of 200 is 60, give or take 7): a wide band, not a count a rotation would make exact.
    const share = await shareOfB(host, 200);
    expect(share).toBeGreaterThanOrEqual(34);
    expect(share).toBeLessThanOrEqual(86);

    const m = manager();
    await ageStage(rel!.id, 2);
    await m.tick(); // the first stage's wait is over: the second stage
    expect(await getRoute(host, { adminUrl })).toMatchObject({ rollout: { percent: 60 } });
    expect(await shareOfB(host, 200)).toBeGreaterThanOrEqual(95); // 60% of 200 is 120
    await ageStage(rel!.id, 2);
    await m.tick(); // the last stage's wait is over: everyone
    expect((await releases(s.appId))[0]).toMatchObject({ status: "completed" });
    expect((await getRoute(host, { adminUrl }))?.rollout).toBeUndefined();
    expect(await visitors(host, 10)).toEqual(Array(10).fill("200:B"));
    await until(async () => !(await running(a)), "the old version to stop");
    expect(await running(b)).toBe(true);
    expect((await row(b)).status).toBe("live");
  }, 150_000);

  it("an abort sends everyone back to the old version, which is live again; the new version stops", async () => {
    const { s, a, b, host } = await releaseOfB();
    const m = manager();
    const [rel] = await releases(s.appId);
    await m.abort(s.appId, rel!.id);
    expect((await row(a)).status).toBe("live");
    expect((await row(b)).status).toBe("superseded");
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: a });
    expect((await getRoute(host, { adminUrl }))?.rollout).toBeUndefined();
    expect(await visitors(host, 10)).toEqual(Array(10).fill("200:A"));
    await until(async () => !(await running(b)), "the new version to stop");
    expect(await running(a)).toBe(true);
  }, 150_000);

  it("a rising 5xx rate rolls it back by itself, and a hold stops the stages but not the rule", async () => {
    const { s, a, b, host } = await releaseOfB();
    const m = manager();
    const [rel] = await releases(s.appId);
    await m.hold(s.appId, rel!.id);
    await ageStage(rel!.id, 60);
    await m.tick();
    expect((await releases(s.appId))[0]).toMatchObject({ status: "held", stageIndex: 0 }); // held: no advance, however long
    for (let i = 0; i < 18; i++) m.observe(b, 200);
    for (let i = 0; i < 2; i++) m.observe(b, 502);
    await m.tick();
    expect((await releases(s.appId))[0]).toMatchObject({ status: "rolled_back", requests: 20, errors: 2 });
    expect((await row(a)).status).toBe("live");
    expect(await visitors(host, 10)).toEqual(Array(10).fill("200:A"));
    await until(async () => !(await running(b)), "the new version to stop");
  }, 150_000);

  it("a newer deploy replaces the release: it ends, and the next one is against the version that was serving before, not the one it replaced", async () => {
    const { s, a, b, host } = await releaseOfB();
    const c = await seedDeployment(s, images.b);
    await deploy(s, c);
    const all = (await releases(s.appId)).sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
    expect(all.map((r) => r.status)).toEqual(["aborted", "progressing"]);
    expect(all[0]!.reason).toContain("newer deployment");
    expect(all[1]).toMatchObject({ deploymentId: c, previousDeploymentId: a });
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: c, rollout: { deploymentId: a } });
    expect((await row(b)).status).toBe("superseded");
    expect(await running(a)).toBe(true);
    expect(await running(c)).toBe(true);
    await until(async () => !(await running(b)), "the replaced version to stop");
  }, 180_000);

  it("a restart sets the proxy right from the database: a route that is gone comes back with its split, at the stored stage", async () => {
    const { s, b, host } = await releaseOfB();
    const [rel] = await releases(s.appId);
    await t.db.update(rollout).set({ stageIndex: 1 }).where(eq(rollout.id, rel!.id));
    await removeRoute(host, { adminUrl });
    expect(await getRoute(host, { adminUrl })).toBeNull();
    await manager().start(); // a new process
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: b, rollout: { percent: 60 } });
  }, 150_000);

  it("a server start does not stop the old version of a release that is running", async () => {
    const { s, a } = await releaseOfB();
    expect(await retireContainers(t.db, { appId: s.appId, stopTimeoutSeconds: 2 })).toBe(0);
    expect(await running(a)).toBe(true);
  }, 150_000);
});

describe("an app with rolling releases off", () => {
  it("deploys as before: all traffic switches at once, no release, and the old version stops after the grace period", async () => {
    const { s, a, b, host } = await releaseOfB(false);
    expect(await releases(s.appId)).toHaveLength(0);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: b });
    expect((await getRoute(host, { adminUrl }))?.rollout).toBeUndefined();
    expect(await visitors(host, 10)).toEqual(Array(10).fill("200:B"));
    expect(await running(a)).toBe(false);
  }, 150_000);
});
