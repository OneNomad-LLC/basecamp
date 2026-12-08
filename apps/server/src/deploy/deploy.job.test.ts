import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { request as requestTls } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { DEPLOY_JOB_TYPE } from "../build/build.job.ts";
import { app, cronJob, deployment, domain, environment, job, project, server } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { inspectContainer, listContainers, removeContainer, runContainer } from "../docker/containers.ts";
import { buildImage, ensureImagePulled, removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { nextCacheVolume, removeVolume } from "../docker/volumes.ts";
import { enqueue, registerHandler, resetHandlers, runWorker } from "../jobs/queue.ts";
import { encrypt } from "../crypto.ts";
import { removeAppOutsideDatabase } from "../projects/teardown.ts";
import { readLogs } from "../logs/store.ts";
import { autoAddress } from "../proxy/address.ts";
import { ensureBaseConfig, getDomainRoute, getRoute, removeDomainRoute, setDomainRoute, setRoute } from "../proxy/caddy.ts";
import { wasLive } from "./retention.ts";
import { DockerError } from "../docker/errors.ts";
import { routeHostname } from "../proxy/address.ts";
import { containerName } from "./names.ts";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { registerGateEndpoint } from "../gate/endpoint.ts";
import type { Gate } from "../gate/gate.ts";
import { deriveGateSecret, startGate } from "../gate/index.ts";
import { setGateSecret } from "../proxy/caddy.ts";
import registerDeployJob, { DeployFailedError, defaultReach, expireKeptVersions, recoverInterruptedWork, runDeploy, type DeployContext } from "./deploy.job.ts";

// Lets a test stop a deploy at a named point until it says go: "runContainer" (before the new container exists) or "setRoute" (the switch).
const gate = vi.hoisted(() => {
  const g = {
    hold: {} as Record<string, Promise<void> | undefined>,
    reached: {} as Record<string, (() => void) | undefined>,
    pause: async (point: string): Promise<void> => {
      const held = g.hold[point];
      if (!held) return;
      g.reached[point]?.();
      await held;
    },
  };
  return g;
});

// Lets one test make the Docker listing (which clean-up after a switch uses) fail; every other call passes through.
const listing = vi.hoisted(() => ({ failWith: null as Error | null, delayMs: 0 }));
vi.mock("../docker/containers.ts", async (original) => {
  const m = await original<typeof import("../docker/containers.ts")>();
  return {
    ...m,
    listContainers: async (...a: Parameters<typeof m.listContainers>) => {
      if (listing.delayMs) await new Promise((r) => setTimeout(r, listing.delayMs));
      return listing.failWith ? Promise.reject(listing.failWith) : m.listContainers(...a);
    },
    runContainer: async (...a: Parameters<typeof m.runContainer>) => { await gate.pause("runContainer"); return m.runContainer(...a); },
  };
});

// Lets one test make reading the log back (the evidence for a diagnosis) fail.
const evidence = vi.hoisted(() => ({ failLastLines: false, hangLastLines: false }));
vi.mock("../logs/store.ts", async (original) => {
  const m = await original<typeof import("../logs/store.ts")>();
  return {
    ...m,
    lastLines: (...a: Parameters<typeof m.lastLines>) =>
      evidence.failLastLines ? Promise.reject(new Error("The log cannot be read.")) : evidence.hangLastLines ? new Promise<never>(() => undefined) : m.lastLines(...a),
  };
});

// Lets one test make the proxy fail on demand: after the next successful route change every route call fails.
const proxy = vi.hoisted(() => ({ breakAfterSet: false, broken: false }));
vi.mock("../proxy/caddy.ts", async (original) => {
  const m = await original<typeof import("../proxy/caddy.ts")>();
  const guard = () => { if (proxy.broken) throw new Error("The proxy is down."); };
  return {
    ...m,
    setRoute: async (...a: Parameters<typeof m.setRoute>) => { await gate.pause("setRoute"); guard(); await m.setRoute(...a); if (proxy.breakAfterSet) proxy.broken = true; },
    removeRoute: async (...a: Parameters<typeof m.removeRoute>) => { guard(); await m.removeRoute(...a); },
  };
});

// Real Docker, real Caddy, real Postgres. Images are a few lines on busybox, built once.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with proxy/caddy.test.ts and the install script
const BASE = "busybox:1.36";
const t = withTestDb();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-apps-${sfx}`;
const caddyName = `nd-test-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dataDirs: string[] = [];
const appIds: string[] = [];
const extraContainers: string[] = [];
const imageTags: string[] = [];
let adminUrl = "";
let httpPort = 0;
let httpsPort = 0;
const reach = defaultReach();

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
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

// ---- images ----------------------------------------------------------------------------------------------------
const serve = (body: string) => `FROM ${BASE}\nRUN mkdir /www && echo ${body} > /www/index.html\n`;
const dockerfiles = {
  a: `${serve("A")}CMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`,
  b: `${serve("B")}CMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`,
  // Prints that it listens on 4000, and does, while the app is configured for 3000.
  wrongPort: `${serve("W")}CMD ["sh","-c","echo 'Server listening on port 4000'; exec httpd -f -p 4000 -h /www"]\n`,
  exits: `FROM ${BASE}\nCMD ["sh","-c","echo 'fatal: cannot read config file'; exit 3"]\n`,
  // `tail` on an endless line holds it all in memory: PID 1 is killed by the memory limit.
  oom: `FROM ${BASE}\nCMD ["sh","-c","echo allocating; exec tail /dev/zero"]\n`,
  // Like a Next.js image: a working directory, and the app runs as a user that is not root (task 5.2).
  nextUser: `${serve("N")}WORKDIR /app\nUSER 1000:1000\nCMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`,
  // Starts fine and never listens.
  silent: `FROM ${BASE}\nCMD ["sh","-c","echo booting; exec sleep 600"]\n`,
} as const;
const images = {} as Record<keyof typeof dockerfiles, string>;
const imageOwner = { appId: `app_imgs${sfx}` };

// ---- seeding ---------------------------------------------------------------------------------------------------
interface Seeded { orgId: string; userId: string; appId: string; envId: string; slug: string; dataDir: string }

async function seedApp(names: { appSlug?: string; projectSlug?: string } = {}): Promise<Seeded> {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const proj = await seedProject(t.db, org.id);
  await t.db.update(project).set({ slug: names.projectSlug ?? "proj" }).where(eq(project.id, proj.id));
  const appId = newId(idPrefixes.app);
  const slug = names.appSlug ?? `web${randomBytes(3).toString("hex")}`;
  await t.db.insert(app).values({
    id: appId, organisationId: org.id, projectId: proj.id, serverId: server.id, name: "Web", slug, port: 3000, healthCheckPath: "/",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  });
  const envId = newId(idPrefixes.environment);
  await t.db.insert(environment).values({ id: envId, organisationId: org.id, appId, kind: "production" });
  appIds.push(appId);
  const dataDir = await mkdtemp(join(tmpdir(), `nd-deployjob-${sfx}-`));
  dataDirs.push(dataDir);
  return { orgId: org.id, userId: user.id, appId, envId, slug, dataDir };
}

/** A deployment as the build job leaves it: `starting`, image set, build succeeded, the rest pending. */
async function seedDeployment(s: Seeded, image: string, over: { status?: "starting" | "checking"; memoryLimitMb?: number; healthCheckPath?: string; framework?: "nextjs"; skew?: true | string } = {}) {
  const id = newId(idPrefixes.deployment);
  const at = new Date().toISOString();
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: s.appId, environmentId: s.envId, ref: "ref", image, status: over.status ?? "starting",
    steps: [
      { name: "build", status: "succeeded", startedAt: at, finishedAt: at },
      ...(["start_container", "health_check", "switch_traffic"] as const).map((name) => ({ name, status: "pending" as const, startedAt: null, finishedAt: null })),
    ],
    configSnapshot: { port: 3000, healthCheckPath: over.healthCheckPath ?? "/", cpuLimit: 0.5, memoryLimitMb: over.memoryLimitMb ?? 64, buildSettings: {}, ...(over.framework ? { framework: over.framework } : {}), ...(over.skew ? { skewId: over.skew === true ? id : over.skew } : {}) },
    actorType: "user", actorUserId: s.userId, startedAt: new Date(),
  });
  return id;
}

const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const liveIds = async (envId: string) => (await t.db.select({ id: deployment.id }).from(deployment).where(sql`${deployment.environmentId} = ${envId} and ${deployment.status} = 'live'`)).map((r) => r.id);
const ctxFor = (s: Seeded, over: Partial<DeployContext> = {}): DeployContext => ({
  db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, graceMs: 300, stopTimeoutSeconds: 2,
  health: { intervalMs: 250, requestTimeoutMs: 2000, startupMs: 4000 }, retention: false,
  // The switch sends a request through the proxy (Host header and all) before it commits; Caddy's listener is on a published port here.
  caddyHttpUrl: `http://127.0.0.1:${httpPort}`, ...over,
});
const run = (s: Seeded, id: string, over: Partial<DeployContext> = {}, signal = new AbortController().signal) =>
  runDeploy(ctxFor(s, over), { payload: { deploymentId: id } }, signal);
const containersOf = (id: string, appId: string) => listContainers({ appId, deploymentId: id });
const logsOf = (s: Seeded, id: string) => readLogs({ dataDir: s.dataDir, deploymentId: id });
const isClosed = (s: Seeded, id: string) => existsSync(join(s.dataDir, "logs", `${id}.closed`));
const hostOf = async (s: Seeded, id: string) => routeHostname(t.db, await row(id));

/** The row as the API would show it: it must satisfy the public entity. */
function expectValidEntity(r: Awaited<ReturnType<typeof row>>) {
  const parsed = deploymentSchema.safeParse({
    id: r.id, organisationId: r.organisationId, appId: r.appId, environmentId: r.environmentId, environmentKind: "production", ref: r.ref, image: r.image,
    status: r.status, url: null, rolledBackFrom: null, steps: r.steps, failure: r.failure, createdBy: { type: "user", userId: r.actorUserId, label: null },
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, finishedAt: r.finishedAt?.toISOString() ?? null,
  });
  expect(parsed.error?.issues).toBeUndefined();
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
/** Through Docker Desktop's published port a connection can reset for reasons unrelated to Caddy: try again. */
async function answer(hostname: string, expected?: string, path = "/", headers: Record<string, string> = {}) {
  let last: unknown;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await get(hostname, path, headers);
      if (!expected || r.body === expected) return r;
      last = r;
    } catch (e) { last = e; }
    await sleep(200);
  }
  throw new Error(`no good answer from ${hostname}: ${JSON.stringify(last)}`);
}

async function rawRun(name: string, image: string, cmd: string, extra: Record<string, unknown> = {}) {
  const c = await docker().createContainer({ name, Image: image, Cmd: ["sh", "-c", cmd], ...extra, HostConfig: { NetworkMode: net, ...((extra.HostConfig as object) ?? {}) } });
  extraContainers.push(c.id);
  await c.start();
  return c;
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  httpsPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
    await ensureNetwork(net);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await rawRun(caddyName, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {}, "443/tcp": {} },
      HostConfig: { ExtraHosts: ["host.docker.internal:host-gateway"], PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }], "443/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpsPort) }] } },
    });
    await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy");
    await ensureBaseConfig({ adminUrl });
    const ctxDir = await mkdtemp(join(tmpdir(), `nd-deployimg-${sfx}-`));
    dataDirs.push(ctxDir);
    for (const [key, text] of Object.entries(dockerfiles)) {
      const dir = join(ctxDir, key);
      await mkdir(dir);
      await writeFile(join(dir, "Dockerfile"), text);
      const tag = `nd-test/${sfx}-${key.toLowerCase()}:1`;
      await buildImage({ contextDir: dir, tag, owner: imageOwner });
      imageTags.push(tag);
      images[key as keyof typeof dockerfiles] = tag;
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
  for (const appId of appIds) await removeVolume(nextCacheVolume(appId)).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dataDirs) await rm(d, { recursive: true, force: true });
}
afterAll(cleanup);
beforeEach(async () => {
  await t.reset();
  resetHandlers();
  proxy.breakAfterSet = false;
  proxy.broken = false;
  gate.hold = {};
  gate.reached = {};
  evidence.failLastLines = false;
  evidence.hangLastLines = false;
  listing.delayMs = 0;
});

/** Deploy version A of a fresh app and return it live. */
async function liveA() {
  const s = await seedApp();
  const first = await seedDeployment(s, images.a);
  await run(s, first);
  expect((await row(first)).status).toBe("live");
  return { s, first, host: await hostOf(s, first) };
}

describe("a first deploy", () => {
  it("goes live, answers on its address, and records every step", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    await run(s, id);

    const r = await row(id);
    expect(r.status).toBe("live");
    expect(r.finishedAt).not.toBeNull();
    expect(r.failure).toBeNull();
    expect(r.steps.map((x) => [x.name, x.status])).toEqual([["build", "succeeded"], ["start_container", "succeeded"], ["health_check", "succeeded"], ["switch_traffic", "succeeded"]]);
    for (const st of r.steps.slice(1)) expect(Date.parse(st.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(st.startedAt!));
    expectValidEntity(r);
    expect(await liveIds(s.envId)).toEqual([id]);

    const host = await hostOf(s, id);
    expect(await getRoute(host, { adminUrl })).toEqual({ hostname: host, upstream: `${containerName(id)}:3000`, deploymentId: id });
    expect(await answer(host)).toEqual({ status: 200, body: "A" });

    // The container: named from the deployment, labelled, limited, on the apps network, PORT set, restart policy, log rotation.
    const [c] = await containersOf(id, s.appId);
    expect(c).toMatchObject({ name: containerName(id), running: true, owner: { appId: s.appId, deploymentId: id } });
    const raw = await docker().getContainer(c!.id).inspect();
    expect(raw.Config.Env).toContain("PORT=3000");
    expect(raw.HostConfig).toMatchObject({ NetworkMode: net, Memory: 64 * 1024 * 1024, NanoCpus: 5e8, RestartPolicy: { Name: "unless-stopped" } });
    expect(raw.HostConfig.LogConfig).toEqual({ Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } });
    // Only the dev setup publishes a port (on 127.0.0.1) so the server can reach the container.
    expect(Object.keys(raw.HostConfig.PortBindings ?? {}).length).toBe(reach === "published" ? 1 : 0);

    const logs = await logsOf(s, id);
    expect(isClosed(s, id)).toBe(true);
    expect(logs.map((l) => l.step)).toEqual(expect.arrayContaining(["start_container", "health_check", "switch_traffic"]));
    expect(logs.every((l) => l.stream === "system")).toBe(true);
  }, 90_000);

  it("logs clean-up that fails after the switch, with Docker's own reason and nothing from the app, and stays live", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    const lines: { obj: Record<string, unknown>; msg: string }[] = [];
    const log = { warn: (obj: Record<string, unknown>, msg: string) => { lines.push({ obj, msg }); }, error: () => undefined };
    listing.failWith = new DockerError("docker_unavailable", "The Docker daemon did not answer.", { cause: new Error("token=hunter2") });
    try {
      await run(s, id, { log });
    } finally {
      listing.failWith = null;
    }
    expect((await row(id)).status).toBe("live");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.obj).toEqual({ deploymentId: id, reason: "The Docker daemon did not answer." });
    expect(JSON.stringify(lines)).not.toContain("hunter2");
  }, 60_000);

  it("registers the handler for the deploy job type through the default export, once", async () => {
    const deps = { db: t.db, config: { dataDir: await mkdtemp(join(tmpdir(), `nd-reg-${sfx}-`)), caddyAdminUrl: adminUrl, caddyContainer: caddyName } };
    dataDirs.push(deps.config.dataDir);
    await registerDeployJob(deps);
    await expect(registerDeployJob(deps)).rejects.toThrow(/already registered/);
    expect(DEPLOY_JOB_TYPE).toBe("deploy");
  });
});

describe("environment variables (task 2.3)", () => {
  const PLAIN = "plain-run-value-3";
  const SECRET = "s3cret-run-value-8";
  const KEY = randomBytes(32);
  let envImage = "";

  /** The fixture app prints and serves PLAIN_VAR and SECRET_VAR; PORT here must lose to the platform's. */
  async function seedWithVars(s: Seeded, over: { healthCheckPath?: string } = {}) {
    if (!envImage) {
      envImage = `nd-test/${sfx}-envapp:1`;
      await buildImage({ contextDir: join(import.meta.dirname, "../../../../e2e/fixtures/env-app"), tag: envImage, owner: imageOwner });
      imageTags.push(envImage);
    }
    const id = await seedDeployment(s, envImage, over);
    const vars = [{ key: "PLAIN_VAR", value: PLAIN, secret: false }, { key: "PORT", value: "9999", secret: false }, { key: "SECRET_VAR", value: SECRET, secret: true }];
    await t.db.update(deployment).set({ envHash: "h".repeat(64), envSnapshot: encrypt(JSON.stringify(vars), KEY) }).where(eq(deployment.id, id));
    return id;
  }

  it("starts the container with the set the deployment holds, PORT stays the platform's, and the secret is in no log line", async () => {
    const s = await seedApp();
    const id = await seedWithVars(s);
    await run(s, id, { encryptionKey: KEY });
    expect((await row(id)).status).toBe("live");

    const host = await hostOf(s, id);
    expect((await answer(host, PLAIN, "/plain")).body).toBe(PLAIN);
    expect((await answer(host, SECRET, "/secret")).body).toBe(SECRET);
    const [c] = await containersOf(id, s.appId);
    const env = (await docker().getContainer(c!.id).inspect()).Config.Env;
    expect(env).toEqual(expect.arrayContaining([`PLAIN_VAR=${PLAIN}`, `SECRET_VAR=${SECRET}`, "PORT=3000"]));
    expect(env).not.toContain("PORT=9999");
    expect(JSON.stringify(await logsOf(s, id))).not.toContain(SECRET);
  }, 90_000);

  it("a failed deploy shows the container's output with the secret masked: in the log, the diagnosis and the job's error", async () => {
    const s = await seedApp();
    const id = await seedWithVars(s, { healthCheckPath: "/missing" }); // the fixture answers 404: the health check fails and the container's output is read
    const err = await run(s, id, { encryptionKey: KEY }).then(() => null, (e: unknown) => e as DeployFailedError);
    expect(err).toBeInstanceOf(DeployFailedError);
    const r = await row(id);
    expect(r.status).toBe("failed");
    const everything = JSON.stringify([err!.message, err!.diagnosis, r.failure, await logsOf(s, id)]);
    expect(everything).toContain("run sees secret: ***");
    expect(everything).not.toContain(SECRET);
  }, 90_000);

  it("a deployment from before variables were kept starts with PORT only, and one that holds variables with no key fails without printing them", async () => {
    const s = await seedApp();
    const plain = await seedDeployment(s, images.a);
    await run(s, plain);
    expect((await row(plain)).status).toBe("live");
    const [c] = await containersOf(plain, s.appId);
    expect((await docker().getContainer(c!.id).inspect()).Config.Env.filter((e) => /^(PORT|PLAIN_VAR)=/.test(e))).toEqual(["PORT=3000"]);

    const s2 = await seedApp();
    const withVars = await seedWithVars(s2);
    await expect(run(s2, withVars)).rejects.toBeInstanceOf(DeployFailedError);
    expect(JSON.stringify([(await row(withVars)).failure, await logsOf(s2, withVars)])).not.toContain(SECRET);
  }, 90_000);
});

describe("two apps whose names run together (B1)", () => {
  it("app a-b in project c and app a in project b-c each keep their own address and their own traffic", async () => {
    const one = await seedApp({ appSlug: "a-b", projectSlug: "c" });
    const two = await seedApp({ appSlug: "a", projectSlug: "b-c" });
    const first = await seedDeployment(one, images.a);
    const second = await seedDeployment(two, images.b);
    await run(one, first);
    const hostOne = await hostOf(one, first);
    expect(await answer(hostOne, "A")).toMatchObject({ status: 200 });
    await run(two, second);
    const hostTwo = await hostOf(two, second);
    expect(hostTwo).not.toBe(hostOne);
    expect(await getRoute(hostOne, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await getRoute(hostTwo, { adminUrl })).toMatchObject({ deploymentId: second });
    expect(await answer(hostOne, "A")).toMatchObject({ status: 200 });
    expect(await answer(hostTwo, "B")).toMatchObject({ status: 200 });
    expect((await row(first)).status).toBe("live");
    expect(await containersOf(first, one.appId)).toHaveLength(1);
  }, 120_000);
});

describe("the switch and routes that are not the app's own (B1)", () => {
  it("refuses to replace a route that belongs to another app: failed as address_conflict, the other app keeps serving", async () => {
    const { s: other, first, host: otherHost } = await liveA();
    const s = await seedApp();
    const id = await seedDeployment(s, images.b);
    const host = await hostOf(s, id);
    await setRoute({ hostname: host, upstream: `${containerName(first)}:3000`, deploymentId: first }, { adminUrl });
    await expect(run(s, id)).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "switch_traffic", kind: "address_conflict" });
    expect(r.failure!.reason).toContain(host);
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "succeeded", "failed"]);
    expectValidEntity(r);
    expect(isClosed(s, id)).toBe(true);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await containersOf(id, s.appId)).toHaveLength(0);
    expect(await answer(otherHost, "A")).toMatchObject({ status: 200 });
    expect((await row(first)).status).toBe("live");
    expect(other.appId).not.toBe(s.appId);
  }, 90_000);

  it("takes over a route whose deployment no longer exists (its app was deleted)", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.b);
    const host = await hostOf(s, id);
    await setRoute({ hostname: host, upstream: "nd-gone:3000", deploymentId: "dep_gone" }, { adminUrl });
    await run(s, id);
    expect((await row(id)).status).toBe("live");
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: id });
  }, 60_000);

  it("an app whose address changed: the old address's route is removed when the new one goes live", async () => {
    const s = await seedApp({ appSlug: "my-app" });
    const first = await seedDeployment(s, images.a);
    await run(s, first);
    const newHost = await hostOf(s, first);
    // Before the fix such an app was served at <app>-<project>.<ip>.sslip.io; its route is still there after an upgrade.
    const oldHost = autoAddress({ appSlug: "my-app", projectSlug: "proj", serverIp: "203.0.113.10" }).replace(/-[0-9a-f]{8}\./, ".");
    expect(oldHost).not.toBe(newHost);
    await setRoute({ hostname: oldHost, upstream: `${containerName(first)}:3000`, deploymentId: first }, { adminUrl });

    const second = await seedDeployment(s, images.b);
    await run(s, second);
    expect(await getRoute(newHost, { adminUrl })).toMatchObject({ deploymentId: second });
    expect(await getRoute(oldHost, { adminUrl })).toBeNull();
    expect(await answer(newHost, "B")).toMatchObject({ status: 200 });
  }, 90_000);
});

/** A worker running deploy jobs through the real queue, so a cancel reaches the handler the way it does on a server. */
function startWorker(s: Seeded, over: Partial<DeployContext> = {}) {
  registerHandler(DEPLOY_JOB_TYPE, (j, signal) => runDeploy(ctxFor(s, over), j, signal));
  const stop = new AbortController();
  const done = runWorker({ db: t.db, workerId: "test", pollIntervalMs: 50, concurrency: 4, groupLimits: {}, signal: stop.signal });
  return { enqueue: (deploymentId: string) => enqueue(t.db, { organisationId: s.orgId, type: DEPLOY_JOB_TYPE, payload: { deploymentId } }), stop: async () => { stop.abort(); await done; } };
}
/** Stop a deploy at `point` until `release`; `reached` resolves when it gets there. */
function holdAt(point: "runContainer" | "setRoute") {
  let release!: () => void;
  let reached!: () => void;
  const seen = new Promise<void>((r) => (reached = r));
  gate.hold[point] = new Promise<void>((r) => (release = r));
  gate.reached[point] = reached;
  return { reached: seen, release: () => { delete gate.hold[point]; release(); } };
}
const jobsOf = (id: string) => t.db.select().from(job).where(sql`${job.payload}->>'deploymentId' = ${id}`);

describe("deleting an app while a deploy of it is in flight (B5)", () => {
  /** Run the delete the way the API does (outside the database, then the rows), with `free` called once the delete is waiting. */
  async function deleteApp(s: Seeded, free: () => void) {
    const deleting = removeAppOutsideDatabase(t.db, { dataDir: s.dataDir, caddyAdminUrl: adminUrl, stopWaitMs: 60_000 }, s.appId);
    await sleep(300);
    free();
    await deleting;
    await t.db.delete(app).where(eq(app.id, s.appId));
  }
  async function expectNothingLeft(s: Seeded, id: string, host: string) {
    expect(await listContainers({ appId: s.appId })).toHaveLength(0);
    expect(await getRoute(host, { adminUrl })).toBeNull();
    expect(await jobsOf(id)).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "logs", `${id}.jsonl`)) || existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(false);
  }

  it("before its container starts: no container, route, job or log is left", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    const host = await hostOf(s, id);
    const worker = startWorker(s);
    const hold = holdAt("runContainer");
    await worker.enqueue(id);
    await hold.reached;
    await deleteApp(s, hold.release);
    await worker.stop();
    await expectNothingLeft(s, id, host);
  }, 120_000);

  it("during the health check: no container, route, job or log is left", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.silent);
    const host = await hostOf(s, id);
    const worker = startWorker(s, { health: { intervalMs: 200, requestTimeoutMs: 1000, startupMs: 60_000 } });
    await worker.enqueue(id);
    await until(async () => (await row(id)).status === "checking", "checking");
    await deleteApp(s, () => undefined);
    await worker.stop();
    await expectNothingLeft(s, id, host);
  }, 120_000);

  it("during the switch: the switch finishes first, and then the route, container, job and log are removed", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    const host = await hostOf(s, id);
    const worker = startWorker(s);
    const hold = holdAt("setRoute");
    await worker.enqueue(id);
    await hold.reached; // inside the switch transaction, holding the environment's row lock
    await deleteApp(s, hold.release);
    await worker.stop();
    await expectNothingLeft(s, id, host);
  }, 120_000);

  it("a second delete after a crash half-way finishes the job", async () => {
    const { s, first, host } = await liveA();
    const env = { dataDir: s.dataDir, caddyAdminUrl: adminUrl };
    await removeContainer(containerName(first), { force: true }); // what a first, interrupted delete had already done
    await removeAppOutsideDatabase(t.db, env, s.appId);
    await removeAppOutsideDatabase(t.db, env, s.appId);
    expect(await getRoute(host, { adminUrl })).toBeNull();
    expect(await listContainers({ appId: s.appId })).toHaveLength(0);
  }, 90_000);
});

describe("vercel.json crons (5.5)", () => {
  const withCrons = async (id: string, crons: { path: string; schedule: string }[]) => {
    const cur = await row(id);
    await t.db.update(deployment).set({ configSnapshot: { ...cur.configSnapshot, vercelCrons: crons } }).where(eq(deployment.id, id));
  };
  const jobsOf = async (appId: string) => (await t.db.select().from(cronJob).where(eq(cronJob.appId, appId))).map((j) => `${j.source} ${j.path} ${j.schedule} ${j.timeZone}`).sort();

  it("creates the jobs when the deployment goes live; the next deploy removes one, changes one, and leaves an api job alone", async () => {
    const s = await seedApp();
    const first = await seedDeployment(s, images.a);
    await withCrons(first, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "*/15 * * * *" }, { path: "/api/c", schedule: "@hourly" }]);
    await t.db.insert(cronJob).values({ id: newId(idPrefixes.cronJob), organisationId: s.orgId, appId: s.appId, schedule: "@daily", path: "/mine", source: "api", actorType: "user", actorUserId: s.userId });
    await run(s, first);
    expect((await row(first)).status).toBe("live");
    expect(await jobsOf(s.appId)).toEqual(["api /mine @daily UTC", "vercel.json /api/a 0 5 * * * UTC", "vercel.json /api/b */15 * * * * UTC", "vercel.json /api/c @hourly UTC"]);
    expect((await logsOf(s, first)).some((l) => l.step === "switch_traffic" && l.text === "Cron jobs from vercel.json: 3 added, 0 changed, 0 removed.")).toBe(true);

    const second = await seedDeployment(s, images.b);
    await withCrons(second, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "*/30 * * * *" }]);
    await run(s, second);
    expect((await row(second)).status).toBe("live");
    expect(await jobsOf(s.appId)).toEqual(["api /mine @daily UTC", "vercel.json /api/a 0 5 * * * UTC", "vercel.json /api/b */30 * * * * UTC"]);
  }, 120_000);

  it("a deployment that kept no crons (built before this) leaves the jobs as they are", async () => {
    const s = await seedApp();
    const first = await seedDeployment(s, images.a);
    await t.db.insert(cronJob).values({ id: newId(idPrefixes.cronJob), organisationId: s.orgId, appId: s.appId, schedule: "@daily", path: "/kept", source: "vercel.json", actorType: "user", actorUserId: s.userId });
    await run(s, first);
    expect((await row(first)).status).toBe("live");
    expect(await jobsOf(s.appId)).toEqual(["vercel.json /kept @daily UTC"]);
  }, 120_000);
});

// Task 10.1: every route the switch writes carries the gate and the server's paths when the app has an edge policy, the rolling release's split included, and the switch's
// own probe through the proxy still reaches the new version when the policy turns every visitor away. The gate is the real endpoint on this machine (Caddy reaches it as
// host.docker.internal) with a gate of the test's own that denies everything.
describe("a deploy of an app with an edge policy (task 10.1)", () => {
  const key = randomBytes(32);
  const gated = new Set<string>();
  const denyAll: Gate = { decide: async () => ({ pass: false, status: 403, body: "denied" }), load: async () => undefined, gatedApps: () => gated, version: () => 0 };
  const originalDial = process.env["CAMP_SERVER_DIAL"];
  let gateServer: FastifyInstance | undefined;

  beforeAll(async () => {
    const port = await freePort();
    gateServer = Fastify();
    await gateServer.register(cookie);
    registerGateEndpoint(gateServer, { key, gate: denyAll });
    await gateServer.listen({ port, host: "0.0.0.0" });
    process.env["CAMP_SERVER_DIAL"] = `host.docker.internal:${port}`;
    setGateSecret(deriveGateSecret(key));
    await startGate(denyAll, { db: t.db, caddy: { adminUrl } });
  });
  afterAll(async () => {
    setGateSecret(undefined);
    if (originalDial === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = originalDial;
    await gateServer?.close();
  });

  it("goes live with the gate and the server's paths on the route, and keeps them on a rolling release's split", async () => {
    const s = await seedApp();
    gated.add(s.appId);
    const first = await seedDeployment(s, images.a);
    await run(s, first);
    expect((await row(first)).status).toBe("live");
    const host = await hostOf(s, first);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first, server: true, gate: true });
    expect(await answer(host, "denied")).toEqual({ status: 403, body: "denied" });

    await t.db.update(app).set({ rolloutEnabled: true }).where(eq(app.id, s.appId));
    const second = await seedDeployment(s, images.b);
    await run(s, second);
    expect((await row(second)).status).toBe("live");
    const split = await getRoute(host, { adminUrl });
    expect(split).toMatchObject({ deploymentId: second, server: true, gate: true });
    expect(split?.rollout).toBeDefined();
    expect(await answer(host, "denied")).toEqual({ status: 403, body: "denied" });
  }, 120_000);
});

describe("a second deploy", () => {
  it("replaces the first while requests run throughout, keeps one live row at every look, and stops the old container after the grace period", async () => {
    const { s, first, host } = await liveA();
    const second = await seedDeployment(s, images.b);

    // The requests come from a container on the apps network (through Docker Desktop's published port connections
    // reset at random, which has nothing to do with Caddy). "bad" is any answer that is not 200 with A or B: a missing
    // route, a 502, a wrong body. "neterr" is a connection closed with no answer, which a Caddy reload can cause (Q-9).
    const hammer = await rawRun(
      `nd-test-load-${sfx}`, BASE,
      `end=$(( $(date +%s) + 90 )); ok=0; bad=0; neterr=0
       while [ ! -f /tmp/stop ] && [ $(date +%s) -lt $end ]; do
         body=$(wget -S -O- -T 3 --header 'Host: ${host}' http://${caddyName}:80/ 2>/tmp/err)
         if grep -q -e "error getting response" -e "Connection reset by peer" /tmp/err; then neterr=$((neterr+1))
         elif grep -q "HTTP/1.1 200" /tmp/err && { [ "$body" = A ] || [ "$body" = B ]; }; then ok=$((ok+1))
         else bad=$((bad+1)); { echo "BAD body=[$body]"; cat /tmp/err; } >> /tmp/bad; fi
       done; cat /tmp/bad 2>/dev/null; echo ok=$ok bad=$bad neterr=$neterr`,
    );
    await sleep(1500); // some traffic to the old version first

    // Look at the database every 40 ms for the whole deploy.
    let watching = true;
    const looks: number[] = [];
    let liveAt = 0;
    let oldGoneAt = 0;
    let oldRunningWhileLive = false;
    const watcher = (async () => {
      while (watching) {
        const ids = await liveIds(s.envId);
        looks.push(ids.length);
        if (ids[0] === second && !liveAt) liveAt = Date.now();
        if (liveAt && !oldGoneAt) {
          if (await inspectContainer(containerName(first))) oldRunningWhileLive = true;
          else oldGoneAt = Date.now();
        }
        await sleep(40);
      }
    })();

    const began = Date.now();
    await run(s, second, { graceMs: 2500 });
    const finished = Date.now();
    watching = false;
    await watcher;
    oldGoneAt ||= finished; // run() returns after the old container is removed
    await sleep(500);
    await (await hammer.exec({ Cmd: ["touch", "/tmp/stop"] })).start({});
    await hammer.wait();
    const logs = (await hammer.logs({ stdout: true, stderr: true })).toString();
    const [, ok, bad, neterr] = /ok=(\d+) bad=(\d+) neterr=(\d+)/.exec(logs) ?? [];
    console.log(`deploy switch under load: ${ok} ok, ${bad} bad, ${neterr} closed connections, deploy took ${finished - began} ms`);

    expect(Number(ok)).toBeGreaterThan(30);
    expect(bad, logs).toBe("0");
    // The same allowance proxy/caddy.test.ts documents: Caddy closes a rare new connection while it reloads.
    expect(Number(neterr)).toBeLessThanOrEqual(Number(ok) * 0.05);

    expect(looks.length).toBeGreaterThan(20);
    expect(looks.every((n) => n === 1)).toBe(true); // never none, never two
    expect(await liveIds(s.envId)).toEqual([second]);
    expect((await row(first)).status).toBe("superseded");
    expect((await row(second)).status).toBe("live");
    expectValidEntity(await row(first));
    expectValidEntity(await row(second));

    // The old container kept running after the switch, then went, and the new one remains.
    expect(oldRunningWhileLive).toBe(true);
    expect(oldGoneAt - liveAt).toBeGreaterThanOrEqual(2000);
    expect(await containersOf(first, s.appId)).toHaveLength(0);
    expect(await containersOf(second, s.appId)).toHaveLength(1);
    expect(await answer(host, "B")).toMatchObject({ status: 200, body: "B" });
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: second });
  }, 150_000);

  it("removes containers left by superseded deployments the next time a deploy finishes (a grace period cut short)", async () => {
    const { s, first } = await liveA();
    const second = await seedDeployment(s, images.b);
    // Simulate a process that died during the grace period: abort the job right after the switch.
    const ctl = new AbortController();
    const done = run(s, second, { graceMs: 60_000 }, ctl.signal);
    await until(async () => (await row(second)).status === "live", "second live");
    ctl.abort();
    await done; // returns normally, the old container is still there
    expect(await containersOf(first, s.appId)).toHaveLength(1);

    const third = await seedDeployment(s, images.a);
    await run(s, third);
    expect(await liveIds(s.envId)).toEqual([third]);
    expect(await containersOf(first, s.appId)).toHaveLength(0);
    expect(await containersOf(second, s.appId)).toHaveLength(0);
  }, 120_000);
});

describe("a deploy that fails before the switch leaves the old version serving", () => {
  async function expectOldStillServing(s: Seeded, first: string, host: string, bad: string) {
    expect(await liveIds(s.envId)).toEqual([first]);
    expect((await row(first)).status).toBe("live");
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
    expect(await containersOf(bad, s.appId)).toHaveLength(0);
    expect(await containersOf(first, s.appId)).toHaveLength(1);
  }

  it("a new version listening on the wrong port: failed as wrong_port, container gone", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.wrongPort);
    const err = await run(s, bad).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeployFailedError);

    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.finishedAt).not.toBeNull();
    expect(r.failure).toMatchObject({ step: "health_check", kind: "wrong_port", servingDeploymentId: first });
    expect(r.failure!.reason).toMatch(/4000/);
    expect(r.failure!.command).toMatch(/--port 4000/);
    expect(r.failure!.lastLines.join("\n")).toMatch(/listening on port 4000/);
    expect((err as DeployFailedError).message).toBe(r.failure!.reason);
    expect(r.steps.map((x) => [x.name, x.status])).toEqual([["build", "succeeded"], ["start_container", "succeeded"], ["health_check", "failed"], ["switch_traffic", "skipped"]]);
    expectValidEntity(r);

    const logs = await logsOf(s, bad);
    expect(logs.at(-1)).toMatchObject({ stream: "system", text: r.failure!.reason });
    expect(isClosed(s, bad)).toBe(true);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("a new version that exits at once: failed as exited_early with the exit code, old version still serves", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.exits);
    await expect(run(s, bad)).rejects.toBeInstanceOf(DeployFailedError);

    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "health_check", kind: "exited_early", servingDeploymentId: first });
    expect(r.failure!.reason).toMatch(/code 3/);
    expect(r.failure!.reason).toMatch(/cannot read config file/);
    expect(r.failure!.lastLines.join("\n")).toMatch(/fatal: cannot read config file/);
    expectValidEntity(r);
    expect(isClosed(s, bad)).toBe(true);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("a new version killed for memory: failed as out_of_memory", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.oom, { memoryLimitMb: 32 });
    await expect(run(s, bad)).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ kind: "out_of_memory" });
    expect(r.failure!.reason).toMatch(/32 MB/);
    expectValidEntity(r);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("with no earlier version, a failed first deploy leaves nothing live and says so", async () => {
    const s = await seedApp();
    const bad = await seedDeployment(s, images.exits);
    await expect(run(s, bad)).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(bad);
    expect(r.failure).toMatchObject({ kind: "exited_early", servingDeploymentId: null });
    expect(r.failure!.reason).toMatch(/nothing is serving traffic/);
    expect(await getRoute(await hostOf(s, bad), { adminUrl })).toBeNull();
    expect(await containersOf(bad, s.appId)).toHaveLength(0);
  }, 60_000);

  it("a server address that is a domain name ends the deployment as failed with address_unavailable, not stuck in starting", async () => {
    const s = await seedApp();
    await t.db.update(server).set({ address: "deploy.example.com" }).where(eq(server.organisationId, s.orgId));
    const id = await seedDeployment(s, images.a);
    await expect(run(s, id)).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ kind: "address_unavailable", step: "start_container" });
    expect(r.failure!.reason).toContain("deploy.example.com");
    expect(isClosed(s, id)).toBe(true);
    expect(await containersOf(id, s.appId)).toHaveLength(0);
    expectValidEntity(r);
  }, 60_000);

  it("a missing image fails at start_container with the reason in the log", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, `nd-test/missing-${sfx}:1`);
    await expect(run(s, bad)).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure!.step).toBe("start_container");
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "failed", "skipped", "skipped"]);
    expect((await logsOf(s, bad)).some((l) => l.step === "start_container" && /not found/i.test(l.text))).toBe(true);
    expectValidEntity(r);
    await expectOldStillServing(s, first, host, bad);
  }, 60_000);

  it("a route switch the proxy refuses fails at switch_traffic; the route and old version are untouched", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.b);
    const dead = `http://127.0.0.1:${await freePort()}`;
    await expect(run(s, bad, { caddyAdminUrl: dead })).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "switch_traffic", kind: "proxy_unavailable", servingDeploymentId: first });
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "succeeded", "failed"]);
    expectValidEntity(r);
    expect(isClosed(s, bad)).toBe(true);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("B8: if reading the evidence hangs, the deployment still ends failed after the time limit", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.exits);
    evidence.hangLastLines = true;
    await expect(run(s, bad, { evidenceTimeoutMs: 500 })).rejects.toBeInstanceOf(DeployFailedError);
    evidence.hangLastLines = false;
    expect((await row(bad)).status).toBe("failed");
    expect(isClosed(s, bad)).toBe(true);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("B9: a version the proxy cannot reach is not switched to: the route is put back, the failure says so, the old version keeps serving", async () => {
    const { s, first, host } = await liveA();
    const apart = `${caddyName}-absent`; // project networks (host level 2) and a proxy that is not on the project's network: the test reaches the container directly, Caddy cannot
    const bad = await seedDeployment(s, images.b);
    await expect(run(s, bad, { hostLevel: 2, caddyContainer: apart, probe: { intervalMs: 200, requestTimeoutMs: 1500, startupMs: 1500 } })).rejects.toBeInstanceOf(DeployFailedError);
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "switch_traffic", kind: "route_not_serving", servingDeploymentId: first });
    expect(r.failure!.reason).toMatch(/through the proxy/);
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "succeeded", "failed"]);
    expectValidEntity(r);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("B8: if gathering the evidence throws, the deployment still ends failed, the log is closed and the container is removed", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.exits);
    const warnings: string[] = [];
    const log = { warn: (_o: Record<string, unknown>, msg: string) => { warnings.push(msg); }, error: () => undefined };
    evidence.failLastLines = true;
    await expect(run(s, bad, { log })).rejects.toBeInstanceOf(DeployFailedError);
    evidence.failLastLines = false;
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.finishedAt).not.toBeNull();
    expect(r.failure).not.toBeNull();
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "failed", "skipped"]);
    expectValidEntity(r);
    expect(isClosed(s, bad)).toBe(true);
    expect(warnings.some((m) => /evidence/.test(m))).toBe(true);
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);

  it("B2: when the old route cannot be put back, the new container is kept, the failure says so, and the next start repairs the route", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.b);
    await t.db.execute(sql.raw(`create or replace function nd_block_${sfx}() returns trigger language plpgsql as $$ begin raise exception 'blocked'; end $$`));
    await t.db.execute(sql.raw(`create trigger nd_block_${sfx} before update on deployment for each row when (new.status = 'live' and new.id = '${bad}') execute function nd_block_${sfx}()`));
    const errors: { obj: Record<string, unknown>; msg: string }[] = [];
    const log = { warn: () => undefined, error: (obj: Record<string, unknown>, msg: string) => { errors.push({ obj, msg }); } };
    proxy.breakAfterSet = true; // the route changes, then the proxy stops answering
    try {
      await expect(run(s, bad, { log })).rejects.toBeInstanceOf(DeployFailedError);
    } finally {
      proxy.breakAfterSet = false;
      proxy.broken = false;
      await t.db.execute(sql.raw(`drop trigger if exists nd_block_${sfx} on deployment`));
    }
    const r = await row(bad);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "switch_traffic", kind: "proxy_unavailable" });
    expect(r.failure!.reason).toMatch(/refused to put the old route back/);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.obj).toMatchObject({ deploymentId: bad, hostname: host });
    expect((await logsOf(s, bad)).some((l) => /kept running/.test(l.text))).toBe(true);
    // The proxy still sends traffic to the new container, so it is still there to answer.
    expect(await containersOf(bad, s.appId)).toHaveLength(1);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: bad });
    expect(await answer(host, "B")).toMatchObject({ status: 200 });

    // The next start puts the route back to the live version, then removes the unwanted container.
    await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2, retention: false });
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await containersOf(bad, s.appId)).toHaveLength(0);
    expect(await answer(host, "A")).toMatchObject({ status: 200 });
  }, 120_000);

  it("if the database refuses the final write after the route changed, the old route is put back", async () => {
    const { s, first, host } = await liveA();
    const bad = await seedDeployment(s, images.b);
    await t.db.execute(sql.raw(`create or replace function nd_block_${sfx}() returns trigger language plpgsql as $$ begin raise exception 'blocked'; end $$`));
    await t.db.execute(sql.raw(`create trigger nd_block_${sfx} before update on deployment for each row when (new.status = 'live' and new.id = '${bad}') execute function nd_block_${sfx}()`));
    try {
      await expect(run(s, bad)).rejects.toBeInstanceOf(DeployFailedError);
    } finally {
      await t.db.execute(sql.raw(`drop trigger if exists nd_block_${sfx} on deployment`));
    }
    expect((await row(bad)).failure).toMatchObject({ step: "switch_traffic" });
    await expectOldStillServing(s, first, host, bad);
  }, 90_000);
});

describe("cancel", () => {
  it("during the health check: container removed, status cancelled, log closed, old version untouched, returns normally", async () => {
    const { s, first, host } = await liveA();
    const dep = await seedDeployment(s, images.silent);
    const ctl = new AbortController();
    const done = run(s, dep, { health: { intervalMs: 200, requestTimeoutMs: 1000, startupMs: 60_000 } }, ctl.signal);
    await until(async () => (await row(dep)).status === "checking", "checking");
    await sleep(500);
    ctl.abort();
    await done; // does not throw

    const r = await row(dep);
    expect(r.status).toBe("cancelled");
    expect(r.finishedAt).not.toBeNull();
    expect(r.failure).toMatchObject({ kind: "cancelled", servingDeploymentId: first });
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "skipped", "skipped"]);
    expectValidEntity(r);
    expect(isClosed(s, dep)).toBe(true);
    expect(await containersOf(dep, s.appId)).toHaveLength(0);
    expect(await liveIds(s.envId)).toEqual([first]);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
  }, 90_000);

  it("an endpoint that already marked it cancelled: the job still cleans up and does not overwrite the row", async () => {
    const s = await seedApp();
    const dep = await seedDeployment(s, images.silent);
    const ctl = new AbortController();
    const done = run(s, dep, { health: { intervalMs: 200, requestTimeoutMs: 1000, startupMs: 60_000 } }, ctl.signal);
    await until(async () => (await row(dep)).status === "checking", "checking");
    // What the cancel endpoint does: mark the row, then cancelJob aborts the signal.
    await t.db.update(deployment).set({ status: "cancelled", finishedAt: new Date() }).where(eq(deployment.id, dep));
    ctl.abort();
    await done;
    const r = await row(dep);
    expect(r.status).toBe("cancelled");
    expect(r.failure).toBeNull();
    expect(isClosed(s, dep)).toBe(true);
    expect(await containersOf(dep, s.appId)).toHaveLength(0);
  }, 90_000);
});

describe("running the handler again", () => {
  it("does nothing for a deployment that is live, failed or not yet built", async () => {
    const { s, first } = await liveA();
    const before = (await containersOf(first, s.appId))[0]!.id;
    await run(s, first);
    expect((await containersOf(first, s.appId)).map((c) => c.id)).toEqual([before]);

    const queued = await seedDeployment(s, images.a);
    await t.db.update(deployment).set({ status: "queued" }).where(eq(deployment.id, queued));
    await run(s, queued);
    expect((await row(queued)).status).toBe("queued");
    expect(await containersOf(queued, s.appId)).toHaveLength(0);
  }, 90_000);

  it("after a crash while starting: removes the leftover container and ends with exactly one, live, with the right route", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    // What a dead run leaves: a container under the deployment's name.
    await runContainer({ image: images.a, name: containerName(id), owner: { appId: s.appId, deploymentId: id }, network: net, port: 3000, env: { PORT: "3000" } });
    const [leftover] = await containersOf(id, s.appId);

    await run(s, id);
    const all = await containersOf(id, s.appId);
    expect(all).toHaveLength(1);
    expect(all[0]!.id).not.toBe(leftover!.id);
    expect((await row(id)).status).toBe("live");
    expect(await getRoute(await hostOf(s, id), { adminUrl })).toMatchObject({ deploymentId: id });
  }, 90_000);

  it("after a crash while checking: starts over, never two containers", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a, { status: "checking" });
    await runContainer({ image: images.a, name: containerName(id), owner: { appId: s.appId, deploymentId: id }, network: net, port: 3000, env: { PORT: "3000" } });
    await run(s, id);
    expect(await containersOf(id, s.appId)).toHaveLength(1);
    const r = await row(id);
    expect(r.status).toBe("live");
    expect(r.steps.map((x) => x.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
  }, 90_000);

  it("B3: after a crash after the route switch with the container gone too, the route goes back to the live version before the re-run, which fails", async () => {
    const { s, first, host } = await liveA();
    const second = await seedDeployment(s, images.exits, { status: "checking" });
    // What a host reboot after setRoute leaves: the route points at the new deployment, whose container does not exist.
    await setRoute({ hostname: host, upstream: `${containerName(second)}:3000`, deploymentId: second }, { adminUrl });
    await expect(run(s, second)).rejects.toBeInstanceOf(DeployFailedError);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: first });
    expect(await answer(host, "A")).toMatchObject({ status: 200 });
  }, 90_000);

  it("B3: with nothing live to go back to, the dead route is removed before the re-run", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.exits, { status: "checking" });
    const host = await hostOf(s, id);
    await setRoute({ hostname: host, upstream: `${containerName(id)}:3000`, deploymentId: id }, { adminUrl });
    await expect(run(s, id)).rejects.toBeInstanceOf(DeployFailedError);
    expect(await getRoute(host, { adminUrl })).toBeNull();
  }, 90_000);

  it("after a crash between the route switch and the commit: only finishes the commit, keeping the running container", async () => {
    const { s, first } = await liveA();
    const before = (await containersOf(first, s.appId))[0]!.id;
    // The state a crash right after setRoute would leave: route to this deployment, row still `checking`.
    await t.db.update(deployment).set({ status: "checking", finishedAt: null }).where(eq(deployment.id, first));
    await run(s, first);
    expect((await row(first)).status).toBe("live");
    expect((await containersOf(first, s.appId)).map((c) => c.id)).toEqual([before]);
    expect(await getRoute(await hostOf(s, first), { adminUrl })).toMatchObject({ deploymentId: first });
    expectValidEntity(await row(first));
  }, 90_000);
});

describe("after a server restart", () => {
  it("fails the job rows left running, fails a stuck build, re-queues a stuck deploy, leaves queued work alone, closes logs", async () => {
    const s = await seedApp();
    const building = await seedDeployment(s, images.a);
    await t.db.update(deployment).set({ status: "building", image: null }).where(eq(deployment.id, building));
    const starting = await seedDeployment(s, images.a);
    const waiting = await seedDeployment(s, images.a);
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "deploy", payload: { deploymentId: waiting }, status: "queued" });
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "deploy", payload: { deploymentId: starting }, status: "running", claimedBy: "dead-worker", claimedAt: sql`now()` });

    const out = await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false });
    expect(out).toEqual({ failed: [building], requeued: [starting] });

    const b = await row(building);
    expect(b.status).toBe("failed");
    expect(b.failure).toMatchObject({ step: "build", kind: "server_restarted" });
    expect(b.steps.map((x) => x.status)).toEqual(["failed", "skipped", "skipped", "skipped"]);
    expect(b.finishedAt).not.toBeNull();
    expectValidEntity(b);
    expect(isClosed(s, building)).toBe(true);

    expect((await row(waiting)).status).toBe("starting");
    const jobs = await t.db.select().from(job).where(eq(job.type, "deploy"));
    expect(jobs.filter((j) => j.status === "queued").map((j) => (j.payload as { deploymentId: string }).deploymentId).sort()).toEqual([starting, waiting].sort());
    expect(jobs.find((j) => j.claimedBy === "dead-worker")!.status).toBe("failed");

    // The re-queued deployment can now run to the end.
    await run(s, starting);
    expect((await row(starting)).status).toBe("live");
  }, 90_000);

  it("B4: a queued deployment whose build job was failed by the restart gets a new build job; one still waiting its turn is left alone", async () => {
    const s = await seedApp();
    const stuck = await seedDeployment(s, images.a);
    const waiting = await seedDeployment(s, images.a);
    for (const id of [stuck, waiting]) await t.db.update(deployment).set({ status: "queued", image: null }).where(eq(deployment.id, id));
    // The build job was running (holding the app's lock, or between claim and status update) when the process died.
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "build", payload: { deploymentId: stuck }, status: "running", claimedBy: "dead-worker", claimedAt: sql`now()`, concurrencyGroup: "build" });
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "build", payload: { deploymentId: waiting }, status: "queued", concurrencyGroup: "build" });

    const out = await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false });
    expect(out).toEqual({ failed: [], requeued: [stuck] });
    const jobs = await t.db.select().from(job).where(eq(job.type, "build"));
    const queuedFor = (id: string) => jobs.filter((j) => j.status === "queued" && (j.payload as { deploymentId: string }).deploymentId === id);
    expect(queuedFor(stuck)).toHaveLength(1);
    expect(queuedFor(stuck)[0]!.concurrencyGroup).toBe("build");
    expect(queuedFor(waiting)).toHaveLength(1);
    expect((await row(stuck)).status).toBe("queued");
    // Running it again changes nothing: now it has a queued job.
    expect((await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false })).requeued).toEqual([]);
  }, 60_000);

  it("a queued deployment from Git whose download the restart cut short gets its download queued again, not a build; one whose download still waits is left alone", async () => {
    const s = await seedApp();
    const stuck = await seedDeployment(s, images.a);
    const waiting = await seedDeployment(s, images.a);
    for (const id of [stuck, waiting]) await t.db.update(deployment).set({ status: "queued", image: null, commitSha: "a".repeat(40) }).where(eq(deployment.id, id));
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "fetch_source", payload: { deploymentId: stuck }, status: "running", claimedBy: "dead-worker", claimedAt: sql`now()` });
    await t.db.insert(job).values({ id: newId(idPrefixes.job), organisationId: s.orgId, type: "fetch_source", payload: { deploymentId: waiting }, status: "queued" });

    const out = await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false });
    expect(out).toEqual({ failed: [], requeued: [stuck] });
    const queued = (await t.db.select().from(job)).filter((j) => j.status === "queued").map((j) => `${j.type} ${(j.payload as { deploymentId: string }).deploymentId}`);
    expect(queued.sort()).toEqual([`fetch_source ${stuck}`, `fetch_source ${waiting}`].sort());
  }, 60_000);

  it("B17: the default export does not settle until recovery has run, so the worker starts after it", async () => {
    const s = await seedApp();
    const stuck = await seedDeployment(s, images.a);
    listing.delayMs = 1200; // recovery lists containers; make it slow
    let settled = false;
    const registered = registerDeployJob({ db: t.db, config: { dataDir: s.dataDir, caddyAdminUrl: adminUrl, caddyContainer: caddyName } }).then(() => { settled = true; });
    await sleep(400);
    expect(settled).toBe(false);
    await registered;
    listing.delayMs = 0;
    const queued = await t.db.select().from(job).where(eq(job.type, "deploy"));
    expect(queued.map((j) => (j.payload as { deploymentId: string }).deploymentId)).toEqual([stuck]);
  }, 60_000);

  it("B17: a deployment whose deploy job is running right now is not queued a second time", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    registerHandler(DEPLOY_JOB_TYPE, async () => { await held; });
    const stop = new AbortController();
    const worker = runWorker({ db: t.db, workerId: "test", pollIntervalMs: 50, concurrency: 2, groupLimits: {}, signal: stop.signal });
    await enqueue(t.db, { organisationId: s.orgId, type: DEPLOY_JOB_TYPE, payload: { deploymentId: id } });
    await until(async () => (await t.db.select().from(job).where(eq(job.status, "running"))).length > 0, "the job running");
    const out = await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false });
    release();
    stop.abort();
    await worker;
    expect(out.requeued).toEqual([]);
    expect((await t.db.select().from(job).where(eq(job.type, "deploy"))).filter((j) => j.status === "queued")).toHaveLength(0);
  }, 60_000);

  it("B13: removes the partial uploads and unpacked build folders a dead process left", async () => {
    const s = await seedApp();
    await mkdir(join(s.dataDir, "uploads"), { recursive: true });
    await mkdir(join(s.dataDir, "builds", "dep_dead"), { recursive: true });
    await writeFile(join(s.dataDir, "uploads", "upl_x.tar.gz.part"), "half");
    await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, retention: false });
    expect(existsSync(join(s.dataDir, "uploads", "upl_x.tar.gz.part"))).toBe(false);
    expect(existsSync(join(s.dataDir, "builds"))).toBe(false);
  }, 60_000);

  it("removes containers of superseded deployments", async () => {
    const { s, first } = await liveA();
    await t.db.update(deployment).set({ status: "superseded" }).where(eq(deployment.id, first));
    expect(await containersOf(first, s.appId)).toHaveLength(1);
    await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2, retention: false });
    expect(await containersOf(first, s.appId)).toHaveLength(0);
  }, 90_000);
});

describe("a deployment never replaces one that was created after it", () => {
  it("older finishing last: it ends superseded (not failed), never serves, its container and log are cleaned up, the newer one keeps the address", async () => {
    const s = await seedApp();
    const older = await seedDeployment(s, images.a);
    const newer = await seedDeployment(s, images.b);
    await run(s, newer);
    const host = await hostOf(s, newer);
    expect(await answer(host, "B")).toMatchObject({ body: "B" });

    await run(s, older); // returns normally: this is not a failure

    const r = await row(older);
    expect(r.status).toBe("superseded");
    expect(r.failure).toBeNull();
    expect(r.finishedAt).not.toBeNull();
    expect(r.steps.map((x) => [x.name, x.status])).toEqual([["build", "succeeded"], ["start_container", "succeeded"], ["health_check", "succeeded"], ["switch_traffic", "skipped"]]);
    expectValidEntity(r);
    expect(await liveIds(s.envId)).toEqual([newer]);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: newer });
    expect(await answer(host, "B")).toMatchObject({ body: "B" });
    expect(await containersOf(older, s.appId)).toHaveLength(0);
    expect(await containersOf(newer, s.appId)).toHaveLength(1);
    expect(isClosed(s, older)).toBe(true);
    expect((await logsOf(s, older)).some((l) => l.stream === "system" && l.text.includes(`A newer deployment (${newer}) was already live`))).toBe(true);
    // The never-live row is not counted as a version that was live (retention and rollback read the switch step).
    expect(wasLive(r)).toBe(false);
    expect(wasLive(await row(newer))).toBe(true);
  }, 120_000);

  it("older finishing first: both go live in turn, the newer one replaces the older, which is then a version that was live", async () => {
    const s = await seedApp();
    const older = await seedDeployment(s, images.a);
    const newer = await seedDeployment(s, images.b);
    await run(s, older);
    await run(s, newer);

    expect(await liveIds(s.envId)).toEqual([newer]);
    const o = await row(older);
    expect(o.status).toBe("superseded");
    expect(o.steps.find((x) => x.name === "switch_traffic")!.status).toBe("succeeded");
    expect(wasLive(o)).toBe(true);
    expect(await answer(await hostOf(s, newer), "B")).toMatchObject({ body: "B" });
  }, 120_000);
});

// Task 1.49: domain mode. The same Caddy, switched to domain mode with its own test authority (last in the file: it changes what
// the others would see). The probe goes to Caddy's HTTPS port with the app's name as the server name; to make a certificate
// "not come", the name is put in automatic HTTPS's skip list, which is what a failed issuance looks like from outside: a handshake
// alert for a name Caddy has no certificate for.
describe("a deploy in domain mode", () => {
  const DOMAIN = `nd${sfx}.example.test`;
  const tls = { domain: DOMAIN, issuer: "internal" as const };
  const SERVER_PATH = `${"/config/apps/http/servers/nd"}`;

  const admin = (method: string, path: string, body?: unknown) =>
    fetch(`${adminUrl}${path}`, { method, headers: { origin: adminUrl, connection: "close", ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const skipCertificatesFor = async (hosts: string[]) => {
    const r = await admin("PATCH", `${SERVER_PATH}/automatic_https`, hosts.length ? { skip_certificates: hosts } : {});
    expect(r.ok, await r.text()).toBe(true);
  };

  /** Over HTTPS to the published port with the name as server name. The certificate is not verified here: the deploy job's own probe is what is under test; the installed-stack test verifies the chain. */
  const secure = (hostname: string) =>
    new Promise<{ status: number; body: string; names: string }>((resolve, reject) => {
      const req = requestTls({ host: "127.0.0.1", port: httpsPort, servername: hostname, headers: { host: hostname }, rejectUnauthorized: false, agent: false }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim(), names: (res.socket as import("node:tls").TLSSocket).getPeerCertificate().subjectaltname ?? "" }));
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("timeout")));
      req.end();
    });

  const domainCtx = (over: Partial<DeployContext> = {}): Partial<DeployContext> => ({
    appsDomain: DOMAIN, tlsIssuer: "internal", caddyHttpUrl: null, caddyHttpsUrl: `https://127.0.0.1:${httpsPort}`, probe: { intervalMs: 200, requestTimeoutMs: 2000, startupMs: 20_000 }, ...over,
  });
  async function seedDomainApp(names: { appSlug?: string } = {}) {
    const s = await seedApp(names);
    await t.db.update(server).set({ wildcardDomain: DOMAIN }).where(eq(server.organisationId, s.orgId));
    return s;
  }

  beforeAll(async () => { await ensureBaseConfig({ adminUrl }, tls); });
  afterAll(async () => { await skipCertificatesFor([]).catch(() => undefined); await ensureBaseConfig({ adminUrl }); });

  it("goes live at https://<label>.<domain>, behind a certificate for that name, and says it waited for it", async () => {
    const s = await seedDomainApp();
    const id = await seedDeployment(s, images.a);
    await run(s, id, domainCtx());
    expect((await row(id)).status, JSON.stringify((await row(id)).failure)).toBe("live");
    const host = await hostOf(s, id);
    expect(host).toBe(`${s.slug}-proj.${DOMAIN}`);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ hostname: host, deploymentId: id });
    const a = await secure(host);
    expect(a).toMatchObject({ status: 200, body: "A" });
    expect(a.names).toBe(`DNS:${host}`);
    expect((await logsOf(s, id)).map((l) => l.text).join("\n")).toContain(`with a certificate for ${host}`);
  }, 120_000);

  it("waits for a certificate that is slow to come, and goes live when it arrives", async () => {
    const s = await seedDomainApp();
    const host = `${s.slug}-proj.${DOMAIN}`;
    await skipCertificatesFor([host]);
    const id = await seedDeployment(s, images.a);
    const done = run(s, id, domainCtx());
    await until(async () => (await getRoute(host, { adminUrl }))?.deploymentId === id, "the route to be added");
    await sleep(1500);
    expect((await row(id)).status).toBe("checking"); // still waiting: it does not report live at an address that fails
    await skipCertificatesFor([]);
    await done;
    expect((await row(id)).status, JSON.stringify((await row(id)).failure)).toBe("live");
    expect(await secure(host)).toMatchObject({ status: 200, body: "A" });
  }, 120_000);

  it("fails with its own diagnosis when the certificate never comes, puts the route back and removes the container", async () => {
    const s = await seedDomainApp();
    const host = `${s.slug}-proj.${DOMAIN}`;
    await skipCertificatesFor([host]);
    const id = await seedDeployment(s, images.a);
    const began = Date.now();
    await expect(run(s, id, domainCtx({ probe: { intervalMs: 200, requestTimeoutMs: 2000, startupMs: 2500 } }))).rejects.toBeInstanceOf(DeployFailedError);
    expect(Date.now() - began).toBeLessThan(40_000); // it gave up at its limit and did not hang
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure, JSON.stringify(r.failure)).toMatchObject({ step: "switch_traffic", kind: "certificate_not_issued" });
    expect(r.failure!.reason).toContain(host);
    expect(r.failure!.nextAction).toMatch(/wildcard.*not proxied/);
    expect(r.failure!.nextAction).toContain("rate limit");
    expect(await getRoute(host, { adminUrl })).toBeNull();
    expect(await containersOf(id, s.appId)).toEqual([]);
    expect(isClosed(s, id)).toBe(true);
    await skipCertificatesFor([]);
  }, 120_000);

  it("a redeploy of the same address and a rollback to it need no new certificate: they go live at once", async () => {
    const s = await seedDomainApp();
    const first = await seedDeployment(s, images.a);
    await run(s, first, domainCtx());
    const host = await hostOf(s, first);
    const serial = (await secure(host)).names;
    const second = await seedDeployment(s, images.b);
    const began = Date.now();
    await run(s, second, domainCtx({ probe: { intervalMs: 200, requestTimeoutMs: 2000, startupMs: 3000 } })); // a short limit: a certificate to be issued would not fit in it
    expect(Date.now() - began).toBeLessThan(15_000);
    expect((await row(second)).status).toBe("live");
    expect(await secure(host)).toMatchObject({ status: 200, body: "B", names: serial });
  }, 120_000);

  it("fails a deployment whose probe cannot reach the proxy, as route_not_serving and not as a certificate problem", async () => {
    const s = await seedDomainApp();
    const id = await seedDeployment(s, images.a);
    await expect(run(s, id, domainCtx({ caddyHttpsUrl: "https://127.0.0.1:1", probe: { intervalMs: 100, requestTimeoutMs: 500, startupMs: 600 } }))).rejects.toBeInstanceOf(DeployFailedError);
    expect((await row(id)).failure).toMatchObject({ kind: "route_not_serving" });
  }, 120_000);
});

describe("custom domains follow the app's live version (task 2.5)", () => {
  const addDomain = (s: Seeded, hostname: string, status: "pending" | "verified") =>
    t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: s.orgId, appId: s.appId, hostname, status, verifiedAt: status === "verified" ? new Date() : null });

  it("a verified domain is routed with the first deploy and switched with the next one; a pending one is never routed", async () => {
    const s = await seedApp();
    const custom = `shop-${sfx}.example.test`;
    await addDomain(s, custom, "verified");
    await addDomain(s, `later-${sfx}.example.test`, "pending");
    const first = await seedDeployment(s, images.a);
    await run(s, first);
    expect(await getDomainRoute(custom, { adminUrl })).toEqual({ hostname: custom, upstream: `${containerName(first)}:3000`, deploymentId: first });
    expect(await answer(custom, "A")).toMatchObject({ status: 200 });
    expect(await getDomainRoute(`later-${sfx}.example.test`, { adminUrl })).toBeNull();

    const second = await seedDeployment(s, images.b);
    await run(s, second);
    expect((await row(second)).status).toBe("live");
    expect(await getDomainRoute(custom, { adminUrl })).toMatchObject({ upstream: `${containerName(second)}:3000`, deploymentId: second });
    expect(await answer(custom, "B")).toMatchObject({ status: 200 });
    // The automatic address is its own route and moved too.
    expect(await answer(await hostOf(s, second), "B")).toMatchObject({ status: 200 });
  }, 120_000);

  it("a server start puts back a missing route, removes one with no domain behind it, and leaves the app's own route alone", async () => {
    const s = await seedApp();
    const custom = `back-${sfx}.example.test`;
    await addDomain(s, custom, "verified");
    const id = await seedDeployment(s, images.a);
    await run(s, id);
    await removeDomainRoute(custom, { adminUrl });
    await setDomainRoute({ hostname: `stray-${sfx}.example.test`, upstream: `${containerName(id)}:3000`, deploymentId: id }, { adminUrl });
    await recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2, retention: false });
    expect(await getDomainRoute(custom, { adminUrl })).toMatchObject({ deploymentId: id });
    expect(await getDomainRoute(`stray-${sfx}.example.test`, { adminUrl })).toBeNull();
    expect(await getRoute(await hostOf(s, id), { adminUrl })).toMatchObject({ deploymentId: id });
  }, 120_000);

  it("deleting the app removes its domains' routes", async () => {
    const s = await seedApp();
    const custom = `gone-${sfx}.example.test`;
    await addDomain(s, custom, "verified");
    const id = await seedDeployment(s, images.a);
    await run(s, id);
    expect(await getDomainRoute(custom, { adminUrl })).not.toBeNull();
    await removeAppOutsideDatabase(t.db, { dataDir: s.dataDir, caddyAdminUrl: adminUrl }, s.appId);
    expect(await getDomainRoute(custom, { adminUrl })).toBeNull();
  }, 120_000);
});

describe("Next.js caches survive a redeploy (task 5.2)", () => {
  /** Exit code of a shell command run in a container as the container's own user. */
  async function exec(containerId: string, cmd: string): Promise<number> {
    const x = await docker().getContainer(containerId).exec({ Cmd: ["sh", "-c", cmd], AttachStdout: true, AttachStderr: true });
    const stream = await x.start({});
    await new Promise<void>((resolve) => { stream.on("end", () => resolve()); stream.resume(); });
    return (await x.inspect()).ExitCode ?? -1;
  }
  const mountsOf = async (id: string, appId: string) => {
    const [c] = await containersOf(id, appId);
    return { id: c!.id, mounts: (await docker().getContainer(c!.id).inspect()).Mounts };
  };

  it("mounts one volume per app at the image's working directory, writable for its user, the same one in every version", async () => {
    const s = await seedApp();
    const first = await seedDeployment(s, images.nextUser, { framework: "nextjs" });
    await run(s, first);
    expect((await row(first)).status).toBe("live");
    const v1 = await mountsOf(first, s.appId);
    expect(v1.mounts).toHaveLength(1);
    expect(v1.mounts[0]).toMatchObject({ Type: "volume", Name: nextCacheVolume(s.appId), Destination: "/app/.next/cache", RW: true });
    expect((await docker().getVolume(nextCacheVolume(s.appId)).inspect()).Labels).toMatchObject({ "dev.nomad-deploy.app": s.appId, "dev.nomad-deploy.volume": "next-cache" });
    // The app's user (1000) can write there: the volume was made writable before the first start.
    expect(await exec(v1.id, "mkdir -p /app/.next/cache/fetch-cache && echo fetched-by-v1 > /app/.next/cache/fetch-cache/k")).toBe(0);
    expect((await logsOf(s, first)).map((l) => l.text).join("\n")).toMatch(/made writable for the app's user \(1000:1000\)/);

    const second = await seedDeployment(s, images.nextUser, { framework: "nextjs" });
    await run(s, second);
    expect((await row(second)).status).toBe("live");
    const v2 = await mountsOf(second, s.appId);
    expect(v2.mounts[0]).toMatchObject({ Name: nextCacheVolume(s.appId), Destination: "/app/.next/cache" });
    expect(await exec(v2.id, "grep -q fetched-by-v1 /app/.next/cache/fetch-cache/k")).toBe(0);
    expect((await logsOf(s, second)).map((l) => l.text).join("\n")).not.toMatch(/made writable/); // done once
  }, 180_000);

  it("gives nothing to an app that is not Next.js", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.a);
    await run(s, id);
    expect((await row(id)).status).toBe("live");
    expect((await mountsOf(id, s.appId)).mounts).toEqual([]);
    await expect(docker().getVolume(nextCacheVolume(s.appId)).inspect()).rejects.toMatchObject({ statusCode: 404 });
  }, 90_000);

  it("clears the oldest entries when the volume is over its cap, says so in the deployment's log, and the deploy still goes live", async () => {
    const s = await seedApp();
    const first = await seedDeployment(s, images.nextUser, { framework: "nextjs" });
    await run(s, first);
    const v1 = await mountsOf(first, s.appId);
    expect(await exec(v1.id, "mkdir -p /app/.next/cache/images/h1 && dd if=/dev/zero of=/app/.next/cache/images/h1/e bs=1k count=64 2>/dev/null")).toBe(0);
    const second = await seedDeployment(s, images.nextUser, { framework: "nextjs" });
    await run(s, second, { nextCacheCapBytes: 1024 });
    expect((await row(second)).status).toBe("live");
    expect((await logsOf(s, second)).map((l) => l.text).join("\n")).toMatch(/over its .* cap\. Cleared the oldest 1 image-cache entry/);
    const v2 = await mountsOf(second, s.appId);
    expect(await exec(v2.id, "test ! -e /app/.next/cache/images/h1")).toBe(0);
  }, 180_000);

  it("is removed with the app", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, images.nextUser, { framework: "nextjs" });
    await run(s, id);
    await expect(docker().getVolume(nextCacheVolume(s.appId)).inspect()).resolves.toBeDefined();
    await removeAppOutsideDatabase(t.db, { dataDir: s.dataDir, caddyAdminUrl: adminUrl }, s.appId);
    await expect(docker().getVolume(nextCacheVolume(s.appId)).inspect()).rejects.toMatchObject({ statusCode: 404 });
  }, 120_000);
});

describe("skew protection: the previous version of a Next.js app is kept for a window (task 5.3)", () => {
  // Long enough for the rest of the deploy and the checks below on a busy CI runner: 4 s ran out before them once.
  const WINDOW_MS = 15_000;
  const gone = (id: string, appId: string) => until(async () => (await containersOf(id, appId)).length === 0, `the container of ${id} to be removed`, 30_000);
  const running = async (id: string, appId: string) => (await containersOf(id, appId)).some((c) => c.running);
  const next = (s: Seeded, image: string) => seedDeployment(s, image, { framework: "nextjs", skew: true });

  it("passes the deployment id to the container, keeps v1 running with its id routed to it, then stops it at the end of the window", async () => {
    const s = await seedApp();
    const custom = `skew-${sfx}.example.test`;
    await t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: s.orgId, appId: s.appId, hostname: custom, status: "verified", verifiedAt: new Date() });
    const first = await next(s, images.a);
    await run(s, first, { skewWindowMs: WINDOW_MS });
    const [c1] = await containersOf(first, s.appId);
    expect((await docker().getContainer(c1!.id).inspect()).Config.Env).toContain(`NEXT_DEPLOYMENT_ID=${first}`);
    const host = await hostOf(s, first);
    expect((await getRoute(host, { adminUrl }))!.previous).toBeUndefined(); // nothing before it

    const second = await next(s, images.b);
    const switching = Date.now();
    await run(s, second, { skewWindowMs: WINDOW_MS });
    expect((await row(second)).status).toBe("live");
    const old = await row(first);
    expect(old.status).toBe("superseded");
    expect(old.keptUntil!.getTime()).toBeGreaterThanOrEqual(switching + WINDOW_MS); // the window starts at the switch
    expect(old.keptUntil!.getTime()).toBeLessThanOrEqual(Date.now() + WINDOW_MS);
    await sleep(600); // the grace period (300 ms) has passed: the old container is still here
    expect(await running(first, s.appId)).toBe(true);
    expect(await getRoute(host, { adminUrl })).toEqual({
      hostname: host, upstream: `${containerName(second)}:3000`, deploymentId: second,
      previous: { upstream: `${containerName(first)}:3000`, deploymentId: first, skewId: first },
    });
    // The custom domain follows, with the same matchers.
    expect((await getDomainRoute(custom, { adminUrl }))!.previous).toMatchObject({ deploymentId: first, skewId: first });

    // Unlabelled requests get v2; the first version's id, in the header or the query, gets v1.
    expect(await answer(host, "B")).toMatchObject({ status: 200 });
    expect(await answer(host, "A", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });
    expect(await answer(host, "A", `/?dpl=${first}`)).toMatchObject({ status: 200 });
    expect(await answer(custom, "A", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });
    expect(await answer(host, "B", "/", { "x-deployment-id": second })).toMatchObject({ status: 200 });
    const [c2] = await containersOf(second, s.appId);
    expect((await docker().getContainer(c2!.id).inspect()).Config.Env).toContain(`NEXT_DEPLOYMENT_ID=${second}`);
    expect((await logsOf(s, second)).map((l) => l.text).join("\n")).toMatch(/previous version stays running for \d+ minutes? so browser tabs opened on it keep working/);

    // The window ends: matchers removed from the route and the domain's, then the container stops.
    await gone(first, s.appId);
    expect(await getRoute(host, { adminUrl })).toEqual({ hostname: host, upstream: `${containerName(second)}:3000`, deploymentId: second });
    expect((await getDomainRoute(custom, { adminUrl }))!.previous).toBeUndefined();
    expect((await row(first)).keptUntil).toBeNull();
    expect(await answer(host, "B", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });
    expect(await answer(host, "B", `/?dpl=${first}`)).toMatchObject({ status: 200 });
    expect(await running(second, s.appId)).toBe(true);
  }, 120_000);

  it("a third deploy stops the oldest at once and keeps only the one before it", async () => {
    const s = await seedApp();
    const first = await next(s, images.a);
    await run(s, first, { skewWindowMs: 60_000 });
    const second = await next(s, images.b);
    await run(s, second, { skewWindowMs: 60_000 });
    expect(await running(first, s.appId)).toBe(true);
    const third = await next(s, images.a);
    await run(s, third, { skewWindowMs: 60_000 });
    await gone(first, s.appId); // after the grace period, not after the window
    expect((await row(first)).keptUntil).toBeNull();
    expect(await running(second, s.appId)).toBe(true);
    expect((await row(second)).keptUntil).not.toBeNull();
    const host = await hostOf(s, third);
    expect((await getRoute(host, { adminUrl }))!.previous).toMatchObject({ deploymentId: second, skewId: second });
    expect(await answer(host, "B", "/", { "x-deployment-id": second })).toMatchObject({ status: 200 }); // the second version's body
    expect(await answer(host, "A", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 }); // the first id is not kept: the current version answers (its body is A too)
    expect(await liveIds(s.envId)).toEqual([third]);
    await expireKeptVersions({ db: t.db, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2 }); // nothing is due yet
    expect(await running(second, s.appId)).toBe(true);
  }, 180_000);

  it("uses the app's setting (default 60 minutes), and 0 turns it off", async () => {
    const s = await seedApp();
    const first = await next(s, images.a);
    await run(s, first);
    const second = await next(s, images.b);
    await run(s, second);
    const minutes = ((await row(first)).keptUntil!.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThanOrEqual(60);
    // The app's setting is read when a version is replaced.
    await t.db.update(app).set({ skewProtectionMinutes: 0 }).where(eq(app.id, s.appId));
    const third = await next(s, images.a);
    await run(s, third);
    expect((await row(second)).keptUntil).toBeNull();
    expect((await getRoute(await hostOf(s, third), { adminUrl }))!.previous).toBeUndefined();
    await gone(second, s.appId);
    await gone(first, s.appId); // the third deploy released the one kept before
    expect((await logsOf(s, third)).map((l) => l.text).join("\n")).not.toMatch(/skew protection/);
  }, 180_000);

  it("keeps nothing for an app that is not Next.js, or a Next.js version built before skew protection", async () => {
    const s = await seedApp();
    const first = await seedDeployment(s, images.a);
    await run(s, first);
    const second = await seedDeployment(s, images.b);
    await run(s, second);
    expect((await row(first)).keptUntil).toBeNull();
    await gone(first, s.appId);
    expect(await getRoute(await hostOf(s, second), { adminUrl })).toEqual({ hostname: await hostOf(s, second), upstream: `${containerName(second)}:3000`, deploymentId: second });

    const nextOld = await seedDeployment(s, images.a, { framework: "nextjs" }); // no id in the snapshot
    await run(s, nextOld);
    const nextNew = await next(s, images.b);
    await run(s, nextNew);
    expect((await row(nextOld)).keptUntil).toBeNull();
    const [c] = await containersOf(nextNew, s.appId);
    expect((await docker().getContainer(c!.id).inspect()).Config.Env).toContain(`NEXT_DEPLOYMENT_ID=${nextNew}`);
  }, 180_000);

  it("a server start keeps a window that has time left and ends one that has passed", async () => {
    const s = await seedApp();
    const first = await next(s, images.a);
    await run(s, first, { skewWindowMs: 60_000 });
    const second = await next(s, images.b);
    await run(s, second, { skewWindowMs: 60_000 });
    await sleep(600);
    const host = await hostOf(s, second);
    const recover = () => recoverInterruptedWork({ db: t.db, dataDir: s.dataDir, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2, retention: false });

    await recover(); // the old container is superseded, but its window is open: neither it nor its matchers are touched
    expect(await running(first, s.appId)).toBe(true);
    expect((await getRoute(host, { adminUrl }))!.previous).toMatchObject({ deploymentId: first });
    expect(await answer(host, "A", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });

    // The server was down when the window ended.
    await t.db.update(deployment).set({ keptUntil: sql`now() - interval '1 second'` }).where(eq(deployment.id, first));
    await recover();
    expect(await containersOf(first, s.appId)).toHaveLength(0);
    expect((await getRoute(host, { adminUrl }))!.previous).toBeUndefined();
    expect((await row(first)).keptUntil).toBeNull();
    expect(await answer(host, "B", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });
  }, 180_000);

  it("a rollback makes the version it goes back to current and the one it leaves the previous", async () => {
    const s = await seedApp();
    const first = await next(s, images.a);
    await run(s, first, { skewWindowMs: 60_000 });
    const second = await next(s, images.b);
    await run(s, second, { skewWindowMs: 60_000 });
    // A rollback is a new row with the target's image and snapshot (so its build id: the first's).
    const rolled = await seedDeployment(s, images.a, { framework: "nextjs", skew: first });
    await run(s, rolled, { skewWindowMs: 60_000 });
    expect((await row(rolled)).status).toBe("live");
    const host = await hostOf(s, rolled);
    expect((await getRoute(host, { adminUrl }))!.previous).toMatchObject({ deploymentId: second, skewId: second });
    expect(await answer(host, "B", "/", { "x-deployment-id": second })).toMatchObject({ status: 200 });
    expect(await answer(host, "A", "/", { "x-deployment-id": first })).toMatchObject({ status: 200 });
    const [c] = await containersOf(rolled, s.appId);
    expect((await docker().getContainer(c!.id).inspect()).Config.Env).toContain(`NEXT_DEPLOYMENT_ID=${first}`);
    await gone(first, s.appId); // the old kept row of the first version lost its time
    expect(await running(second, s.appId)).toBe(true);
  }, 180_000);
});
