import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deploymentSchema, deploymentStepNames } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { seedProject, seedServer } from "../../test/db.ts";
import { withTestApp, type Credentials } from "../../test/app.ts";
import { encrypt } from "../crypto.ts";
import { resetHandlers } from "../jobs/queue.ts";
import { app, auditEvent, deployment, environment, project, projectMember } from "../db/schema.ts";
import { docker } from "../docker/client.ts";
import { listContainers, removeContainer } from "../docker/containers.ts";
import { buildImage, ensureImagePulled, removeImage } from "../docker/images.ts";
import { ensureNetwork, removeNetwork } from "../docker/networks.ts";
import { readLogs } from "../logs/store.ts";
import { urlFor } from "../projects/address.ts";
import { ensureBaseConfig, getRoute } from "../proxy/caddy.ts";
import { routeHostname } from "../proxy/address.ts";
import { recoverInterruptedWork, runDeploy, type DeployContext } from "./deploy.job.ts";
import { applyRetention } from "./retention.ts";
import { createRollbackRow, rollbacksInFlight } from "./rollback.ts";

// Real Docker, real Caddy, real Postgres, and the real route through Fastify's inject. Images are a few lines on
// busybox, built once and then tagged once per deployment (as the build job tags them: one tag per deployment).
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with proxy/caddy.test.ts and the install script
const BASE = "busybox:1.36";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-rb-${sfx}`;
const caddyName = `nd-test-rbcaddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const extraContainers: string[] = [];
const dataDirs: string[] = [];
const appIds: string[] = [];
const imageTags = new Set<string>();
let adminUrl = "";
let httpPort = 0;
let seq = 0;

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
    await sleep(50);
  }
}

// ---- images: a serves "A", b serves "B", exits never starts ------------------------------------------------------
const serve = (body: string) => `FROM ${BASE}\nRUN mkdir /www && echo ${body} > /www/index.html\nCMD ["sh","-c","exec httpd -f -p $PORT -h /www"]\n`;
const dockerfiles = {
  a: serve("A"),
  b: serve("B"),
  exits: `FROM ${BASE}\nCMD ["sh","-c","echo 'fatal: cannot read config file'; exit 3"]\n`,
} as const;
const sources = {} as Record<keyof typeof dockerfiles, string>;
/** A fresh tag of one of the images, so every deployment has an image of its own, like real builds. */
async function tagOf(kind: keyof typeof dockerfiles): Promise<string> {
  const [repo, tag] = [`nd-test/rb-${sfx}`, `${kind}-${++seq}`];
  await docker().getImage(sources[kind]).tag({ repo, tag });
  imageTags.add(`${repo}:${tag}`);
  return `${repo}:${tag}`;
}

// ---- seeding ---------------------------------------------------------------------------------------------------
interface Seeded { owner: Credentials; orgId: string; userId: string; projectId: string; appId: string; envId: string; slug: string }

async function seedApp(owner?: Credentials, slugOf = "proj"): Promise<Seeded> {
  const o = owner ?? (await t.signedInOwner());
  const server = await seedServer(t.db, o.organisationId);
  const proj = await seedProject(t.db, o.organisationId);
  await t.db.update(project).set({ slug: slugOf }).where(eq(project.id, proj.id));
  const appId = newId(idPrefixes.app);
  const slug = `web${randomBytes(3).toString("hex")}`;
  await t.db.insert(app).values({
    id: appId, organisationId: o.organisationId, projectId: proj.id, serverId: server.id, name: "Web", slug, port: 3000, healthCheckPath: "/",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  });
  const envId = newId(idPrefixes.environment);
  await t.db.insert(environment).values({ id: envId, organisationId: o.organisationId, appId, kind: "production" });
  appIds.push(appId);
  return { owner: o, orgId: o.organisationId, userId: o.userId, projectId: proj.id, appId, envId, slug };
}

const ctxFor = (over: Partial<DeployContext> = {}): DeployContext => ({
  db: t.db, dataDir: t.deps.config.dataDir, caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, graceMs: 300, stopTimeoutSeconds: 2, retention: false, ...over,
});

/** A deployment as the build job leaves it: `starting`, image set, build succeeded. */
async function seedStarting(s: Seeded, image: string): Promise<string> {
  const id = newId(idPrefixes.deployment);
  const at = new Date().toISOString();
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: s.appId, environmentId: s.envId, ref: `ref-${id.slice(-6)}`, image, status: "starting",
    steps: deploymentStepNames.map((name) => ({ name, status: name === "build" ? ("succeeded" as const) : ("pending" as const), startedAt: name === "build" ? at : null, finishedAt: name === "build" ? at : null })),
    configSnapshot: { port: 3000, healthCheckPath: "/", cpuLimit: 0.5, memoryLimitMb: 64, buildSettings: {} },
    // The app's clock, as the server's own rows carry (deploymentsCreate, rollback): "newer wins" compares created_at,
    // and the database default is Postgres's clock, which on Docker Desktop is another machine's.
    actorType: "user", actorUserId: s.userId, startedAt: new Date(), createdAt: new Date(),
  });
  return id;
}

/** Deploys a version of `kind` the way the deploy job does, and returns its row id once it is live. */
async function deploy(s: Seeded, kind: "a" | "b"): Promise<string> {
  const id = await seedStarting(s, await tagOf(kind));
  await runDeploy(ctxFor(), { payload: { deploymentId: id } }, new AbortController().signal);
  expect((await row(id)).status).toBe("live");
  return id;
}

/** A row in any state, for the refusals and the failing image: `wentLive` rows are superseded and have a succeeded switch step. */
async function seedHistoric(s: Seeded, image: string | null, status: "superseded" | "failed" | "cancelled", opts: { wentLive?: boolean; envId?: string; appId?: string } = {}): Promise<string> {
  const id = newId(idPrefixes.deployment);
  const at = new Date();
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: opts.appId ?? s.appId, environmentId: opts.envId ?? s.envId, ref: `ref-${id.slice(-6)}`, image, status,
    steps: deploymentStepNames.map((name) => ({ name, status: name === "switch_traffic" && !(opts.wentLive ?? status === "superseded") ? ("skipped" as const) : ("succeeded" as const), startedAt: at.toISOString(), finishedAt: at.toISOString() })),
    configSnapshot: { port: 3000, healthCheckPath: "/", cpuLimit: 0.5, memoryLimitMb: 64, buildSettings: {} },
    actorType: "user", actorUserId: s.userId, startedAt: at, finishedAt: at,
  });
  return id;
}

const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const rowsOf = async (envId: string) => t.db.select().from(deployment).where(eq(deployment.environmentId, envId));
const liveIds = async (envId: string) => (await t.db.select({ id: deployment.id }).from(deployment).where(sql`${deployment.environmentId} = ${envId} and ${deployment.status} = 'live'`)).map((r) => r.id);
const hostOf = async (id: string) => routeHostname(t.db, await row(id));
const containersOf = (id: string, appId: string) => listContainers({ appId, deploymentId: id });
const isClosed = (id: string) => existsSync(join(t.deps.config.dataDir, "logs", `${id}.closed`));
const auditOf = (action: string) => t.db.select().from(auditEvent).where(eq(auditEvent.action, action));

const rollbackReq = (s: Seeded, body: { deploymentId?: string } = {}, as: Credentials = s.owner, query?: { dryRun: true }) =>
  t.call(routes.appsRollback, { as, params: { project: "proj", app: s.slug }, body: body as never, ...(query ? { query } : {}) });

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
/** Through Docker Desktop's published port a connection can reset for reasons unrelated to Caddy: try again. */
async function answer(hostname: string, expected: string) {
  let last: unknown;
  for (let i = 0; i < 8; i++) {
    try {
      const r = await get(hostname);
      if (r.body === expected) return r;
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

/**
 * Requests from a container on the apps network, as fast as it can go, until stopped. "bad" is any answer that is
 * not 200 with one of `allowed`: a missing route, a 502, a wrong body. "neterr" is a connection closed with no
 * answer, which a Caddy reload can cause (Q-9).
 */
async function startLoad(host: string, allowed: string[]) {
  const ok = allowed.map((a) => `[ "$body" = ${a} ]`).join(" || ");
  const c = await rawRun(
    `nd-test-rbload-${sfx}-${++seq}`, BASE,
    `end=$(( $(date +%s) + 120 )); ok=0; bad=0; neterr=0
     while [ ! -f /tmp/stop ] && [ $(date +%s) -lt $end ]; do
       body=$(wget -S -O- -T 3 --header 'Host: ${host}' http://${caddyName}:80/ 2>/tmp/err)
       if grep -q -e "error getting response" -e "Connection reset by peer" /tmp/err; then neterr=$((neterr+1))
       elif grep -q "HTTP/1.1 200" /tmp/err && { ${ok}; }; then ok=$((ok+1))
       else bad=$((bad+1)); { echo "BAD body=[$body]"; cat /tmp/err; } >> /tmp/bad; fi
     done; cat /tmp/bad 2>/dev/null; echo ok=$ok bad=$bad neterr=$neterr`,
  );
  await sleep(1200); // some traffic to the current version first
  return {
    async stop() {
      await sleep(500);
      await (await c.exec({ Cmd: ["touch", "/tmp/stop"] })).start({});
      await c.wait();
      const logs = (await c.logs({ stdout: true, stderr: true })).toString();
      const [, ok, bad, neterr] = /ok=(\d+) bad=(\d+) neterr=(\d+)/.exec(logs) ?? [];
      return { ok: Number(ok), bad: Number(bad), neterr: Number(neterr), logs };
    },
  };
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
    await ensureNetwork(net);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await rawRun(caddyName, CADDY_IMAGE, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy");
    await ensureBaseConfig({ adminUrl });
    const ctxDir = await mkdtemp(join(tmpdir(), `nd-rbimg-${sfx}-`));
    dataDirs.push(ctxDir);
    for (const [key, text] of Object.entries(dockerfiles)) {
      const dir = join(ctxDir, key);
      await mkdir(dir);
      await writeFile(join(dir, "Dockerfile"), text);
      const tag = `nd-test/rbsrc-${sfx}-${key}:1`;
      await buildImage({ contextDir: dir, tag, owner: { appId: `app_rbimg${sfx}` } });
      imageTags.add(tag);
      sources[key as keyof typeof dockerfiles] = tag;
    }
    // The route handler builds its deploy context from the server's config: point it at this test's Caddy and network.
    Object.assign(t.deps.config, { caddyAdminUrl: adminUrl, caddyHttpUrl: `http://127.0.0.1:${httpPort}`, caddyContainer: caddyName, appsNetwork: net });
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 240_000);

async function cleanup() {
  await Promise.allSettled([...rollbacksInFlight]);
  for (const appId of appIds) for (const c of await listContainers({ appId }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  await Promise.allSettled(extraContainers.map((id) => docker().getContainer(id).remove({ force: true })));
  for (const tag of imageTags) await removeImage(tag, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dataDirs) await rm(d, { recursive: true, force: true });
}
afterAll(cleanup, 120_000);
beforeEach(async () => {
  await t.reset();
  resetHandlers();
  t.deps.deployTuning = { graceMs: 300, stopTimeoutSeconds: 2, retention: false };
});

/** A fresh app with v1 ("A") then v2 ("B") deployed in turn, v2 live. */
async function aThenB() {
  const s = await seedApp();
  const v1 = await deploy(s, "a");
  const v2 = await deploy(s, "b");
  await until(async () => (await containersOf(v1, s.appId)).length === 0, "v1 retired");
  return { s, v1, v2, host: await hostOf(v1) };
}

describe("rolling back", () => {
  it("default target: v1 is live again without a build, a request loop through it sees no wrong answer, and the history, audit and log say what happened", async () => {
    const { s, v1, v2, host } = await aThenB();
    const before = await row(v1);
    expect(await answer(host, "B")).toMatchObject({ status: 200 });
    const load = await startLoad(host, ["A", "B"]);

    const res = await rollbackReq(s);
    const result = await load.stop();
    console.log(`rollback under load: ${result.ok} ok, ${result.bad} bad, ${result.neterr} closed connections`);
    expect(res.statusCode, res.body).toBe(200);
    const body = deploymentSchema.parse(res.json());
    expect(result.ok).toBeGreaterThan(30);
    expect(result.bad, result.logs).toBe(0);
    expect(result.neterr).toBeLessThanOrEqual(result.ok * 0.05); // the allowance proxy/caddy.test.ts documents (Q-9)

    // A new row that reuses v1's image, ref and configuration; v1's row is untouched.
    expect(body.id).not.toBe(v1);
    expect(body).toMatchObject({ status: "live", ref: before.ref, image: before.image, appId: s.appId, environmentId: s.envId, createdBy: { type: "user", userId: s.userId } });
    expect(body.url).toBe(urlFor(t.deps.config, host)); // the live address, as every deployment response carries it
    expect(body.steps.map((x) => [x.name, x.status])).toEqual([["build", "skipped"], ["start_container", "succeeded"], ["health_check", "succeeded"], ["switch_traffic", "succeeded"]]);
    expect(body.failure).toBeNull();
    expect(await liveIds(s.envId)).toEqual([body.id]);
    expect(await answer(host, "A")).toMatchObject({ status: 200, body: "A" });
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: body.id });
    expect(await row(v1)).toEqual(before);
    expect((await row(v2)).status).toBe("superseded");
    expect((await row(body.id)).configSnapshot).toMatchObject({ port: 3000, rollback: { toDeploymentId: v1, fromDeploymentId: v2 } });

    // The current version is retired after the grace period, the rolled-back one runs.
    await until(async () => (await containersOf(v2, s.appId)).length === 0, "v2 retired");
    expect(await containersOf(body.id, s.appId)).toHaveLength(1);

    // The deployment's own log says where it came from, and is closed.
    await until(async () => isClosed(body.id), "log closed");
    const logs = await readLogs({ dataDir: t.deps.config.dataDir, deploymentId: body.id });
    expect(logs.some((l) => l.stream === "system" && l.text.includes(`Rolled back to deployment ${v1}`) && l.text.includes(`from deployment ${v2}`))).toBe(true);

    // Audit: the rollback action, the actor, the new, from and to deployments.
    const [event] = await auditOf("deployment.rollback");
    expect(event).toMatchObject({ actorUserId: s.userId, actorType: "user", targetType: "deployment", targetId: body.id, projectId: s.projectId });
    expect(event!.detail).toMatchObject({ fromDeploymentId: v2, toDeploymentId: v1, ref: before.ref });
    expect(await auditOf("deployment.rollback")).toHaveLength(1);
  }, 150_000);

  it("starts the old image with the variables it had, not the current ones: the row keeps its hash and encrypted set", async () => {
    const { s, v1, v2 } = await aThenB();
    const held = (value: string) => ({ envHash: `hash-of-${value.slice(0, 3)}`, envSnapshot: encrypt(JSON.stringify([{ key: "FEATURE", value, secret: true }]), t.deps.key) });
    await t.db.update(deployment).set(held("old-secret-value")).where(eq(deployment.id, v1));
    await t.db.update(deployment).set(held("new-secret-value")).where(eq(deployment.id, v2));

    const res = await rollbackReq(s);
    expect(res.statusCode, res.body).toBe(200);
    const body = deploymentSchema.parse(res.json());
    expect(body.envHash).toBe("hash-of-old"); // the API shows the hash, never a value
    expect(res.body).not.toContain("old-secret-value");
    const after = await row(body.id);
    expect(after.envSnapshot).toBe((await row(v1)).envSnapshot);
    const [c] = await containersOf(body.id, s.appId);
    expect((await docker().getContainer(c!.id).inspect()).Config.Env).toContain("FEATURE=old-secret-value");
    const logs = JSON.stringify(await readLogs({ dataDir: t.deps.config.dataDir, deploymentId: body.id }));
    expect(logs).not.toContain("old-secret-value");
  }, 150_000);

  it("says nothing about settings when the saved ones are the ones the old version ran with", async () => {
    const { s, v1 } = await aThenB();
    const snap = (await row(v1)).configSnapshot as { port: number; healthCheckPath: string; cpuLimit: number; memoryLimitMb: number; buildSettings: never };
    await t.db.update(app).set({ port: snap.port, healthCheckPath: snap.healthCheckPath, cpuLimit: snap.cpuLimit, memoryLimitMb: snap.memoryLimitMb, buildSettings: snap.buildSettings }).where(eq(app.id, s.appId));
    const res = await rollbackReq(s);
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { note: string | null }).note).toBeNull();
  }, 150_000);

  it("explicit target, with a token that holds the rollback scope for the project: the actor is the token; the default after it undoes the rollback", async () => {
    const s = await seedApp();
    const v1 = await deploy(s, "a");
    const v2 = await deploy(s, "b");
    const v3 = await deploy(s, "a");
    const host = await hostOf(v1);
    const token = await t.tokenFor(s.owner, { scopes: ["rollback"], projectIds: [s.projectId] });

    // The app's saved settings move on after v1 was deployed: the rollback answers with a note that names the difference.
    await t.db.update(app).set({ memoryLimitMb: 640 }).where(eq(app.id, s.appId));
    const res = await t.call(routes.appsRollback, { as: token, params: { project: s.projectId, app: s.slug }, body: { deploymentId: v1 as never } });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { note: string }).note).toMatch(/memoryLimitMb \d+ \(saved: 640\)/);
    expect((res.json() as { note: string }).note).not.toContain("port ");
    const r1 = deploymentSchema.parse(res.json());
    expect(r1).toMatchObject({ status: "live", ref: (await row(v1)).ref, createdBy: { type: "token", tokenId: token.tokenId, userId: s.userId } });
    expect((await row(v2)).status).toBe("superseded"); // v2 was not touched by skipping over it
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
    expect((await auditOf("deployment.rollback"))[0]).toMatchObject({ actorType: "token", actorTokenId: token.tokenId });

    // Default now: the deployment that was live before this rollback (v3), not v1's own row, which runs the live image.
    const res2 = await rollbackReq(s, {}, token);
    expect(res2.statusCode, res2.body).toBe(200);
    expect(deploymentSchema.parse(res2.json())).toMatchObject({ ref: (await row(v3)).ref, image: (await row(v3)).image, status: "live" });
    expect(await rowsOf(s.envId)).toHaveLength(5);
  }, 150_000);

  it("the rollback is quick: from the request to the old version answering at the address, and the request itself, well under ten seconds", async () => {
    const { s, v1, host } = await aThenB();
    const began = performance.now();
    let sawA = 0;
    const poll = (async () => {
      while (!sawA) {
        const r = await get(host).catch(() => null);
        if (r?.body === "A") sawA = performance.now() - began;
        else await sleep(15);
      }
    })();
    const res = await rollbackReq(s);
    const requestMs = performance.now() - began;
    await poll;
    console.log(`rollback timing: request answered after ${Math.round(requestMs)} ms; old version first seen at the address after ${Math.round(sawA)} ms`);
    expect(res.statusCode, res.body).toBe(200);
    expect(sawA).toBeLessThan(10_000);
    expect(requestMs).toBeLessThan(10_000);
    // The request did not wait for the grace period: it answered while the retired version still ran or just after it.
    expect(deploymentSchema.parse(res.json()).ref).toBe((await row(v1)).ref);
  }, 120_000);

  it("while another deployment is still in progress, ordering decides: the rollback goes live and the older deploy later ends superseded without serving", async () => {
    const { s, v1, host } = await aThenB();
    const slowDeploy = await seedStarting(s, await tagOf("b")); // created before the rollback, not started yet
    const res = await rollbackReq(s);
    expect(res.statusCode, res.body).toBe(200);
    const rollbackId = deploymentSchema.parse(res.json()).id;
    expect(await answer(host, "A")).toMatchObject({ body: "A" });

    await runDeploy(ctxFor(), { payload: { deploymentId: slowDeploy } }, new AbortController().signal);
    const late = await row(slowDeploy);
    expect(late.status).toBe("superseded");
    expect(late.failure).toBeNull();
    expect(await liveIds(s.envId)).toEqual([rollbackId]);
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
    expect((await row(v1)).status).toBe("superseded");
  }, 150_000);

  it("the other order: a deployment created after the rollback and finished first wins, and the rollback ends superseded, not failed", async () => {
    const { s, v1, host } = await aThenB();
    const created = await createRollbackRow(t.db, { principal: { kind: "session", userId: s.userId, organisationId: s.orgId, isOwner: true }, project: (await t.db.select().from(project).where(eq(project.id, s.projectId)))[0]!, app: (await t.db.select().from(app).where(eq(app.id, s.appId)))[0]!, ip: "127.0.0.1", now: new Date() });
    await sleep(20);
    const newer = await seedStarting(s, await tagOf("a"));
    await runDeploy(ctxFor(), { payload: { deploymentId: newer } }, new AbortController().signal);
    expect(await liveIds(s.envId)).toEqual([newer]);

    await runDeploy(ctxFor(), { payload: { deploymentId: created.row.id } }, new AbortController().signal);
    const r = await row(created.row.id);
    expect(r.status).toBe("superseded");
    expect(r.failure).toBeNull();
    expect(r.steps.find((x) => x.name === "switch_traffic")!.status).toBe("skipped");
    expect(await liveIds(s.envId)).toEqual([newer]);
    expect((await row(v1)).status).toBe("superseded");
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
  }, 150_000);
});

describe("when the old image will not start", () => {
  it("traffic never leaves the current version, the new row ends failed with a diagnosis, and the answer says why", async () => {
    const s = await seedApp();
    // v1's image exits at once. It was live once (a bad version that was replaced by a good one).
    const bad = await seedHistoric(s, await tagOf("exits"), "superseded");
    const good = await deploy(s, "b");
    const host = await hostOf(good);
    expect(await answer(host, "B")).toMatchObject({ body: "B" });
    const before = await row(good);
    const load = await startLoad(host, ["B"]);

    const res = await rollbackReq(s); // default target: the only earlier version that was live
    const result = await load.stop();
    console.log(`failed rollback under load: ${result.ok} ok, ${result.bad} bad, ${result.neterr} closed connections`);
    expect(res.statusCode).toBe(409);
    const err = res.json() as { code: string; message: string; hint: string; detail: Record<string, unknown> };
    expect(err.code).toBe("rollback_target_unusable");
    expect(err.message).toContain(`traffic stays where it was (deployment ${good})`);
    expect(err.detail).toMatchObject({ reason: "did_not_start", targetDeploymentId: bad, servingDeploymentId: good, kind: "exited_early", step: "health_check" });
    expect(String(err.detail.failureReason)).toContain("exited with code 3");
    expect(err.hint).toContain(String(err.detail.nextAction));
    expect(err.hint).toContain(String(err.detail.command));
    expect(err.detail.lastLines).toEqual(expect.arrayContaining([expect.stringContaining("cannot read config file")]));

    // Traffic: the whole time and after.
    expect(result.ok).toBeGreaterThan(30);
    expect(result.bad, result.logs).toBe(0);
    expect(result.neterr).toBeLessThanOrEqual(result.ok * 0.05);
    expect(await liveIds(s.envId)).toEqual([good]);
    expect(await row(good)).toEqual(before);
    expect(await getRoute(host, { adminUrl })).toMatchObject({ deploymentId: good });
    expect(await answer(host, "B")).toMatchObject({ body: "B" });

    // The failed attempt is its own row with the whole diagnosis; the target's row is untouched.
    const failed = (await rowsOf(s.envId)).find((r) => r.id !== bad && r.id !== good)!;
    expect(failed.status).toBe("failed");
    expect(failed.failure).toMatchObject({ kind: "exited_early", step: "health_check", servingDeploymentId: good });
    expect(failed.steps.map((x) => x.status)).toEqual(["skipped", "succeeded", "failed", "skipped"]);
    expect((await row(bad)).status).toBe("superseded");
    expect(await containersOf(failed.id, s.appId)).toHaveLength(0);
    expect(isClosed(failed.id)).toBe(true);
  }, 150_000);
});

describe("refusals: traffic and rows stay as they were", () => {
  async function expectRefused(s: Seeded, body: { deploymentId?: string }, status: number, code: string, detail: Record<string, unknown>, hintHas: string[] = ["deployments list"]) {
    const rowsBefore = (await rowsOf(s.envId)).length;
    const res = await rollbackReq(s, body);
    expect(res.statusCode, res.body).toBe(status);
    const err = res.json() as { code: string; message: string; hint: string; detail?: Record<string, unknown> };
    expect(err.code).toBe(code);
    expect(err.detail).toMatchObject(detail);
    for (const h of hintHas) expect(err.hint, err.hint).toContain(h);
    expect(await rowsOf(s.envId)).toHaveLength(rowsBefore);
    expect(await auditOf("deployment.rollback")).toHaveLength(0);
    return err;
  }

  it("no earlier deployment that was live: rollback_target_unusable (no_previous)", async () => {
    const s = await seedApp();
    await deploy(s, "a");
    await expectRefused(s, {}, 409, "rollback_target_unusable", { reason: "no_previous" });
  }, 90_000);

  it("the deployment that is live now, or one running the live image: conflict", async () => {
    const { s, v1, v2 } = await aThenB();
    await expectRefused(s, { deploymentId: v2 }, 409, "conflict", { deploymentId: v2, liveDeploymentId: v2 });
    const ok = await rollbackReq(s, { deploymentId: v1 }); // v1 is now running as a new row
    expect(ok.statusCode, ok.body).toBe(200);
    const rowsAfter = (await rowsOf(s.envId)).length;
    const again = await rollbackReq(s, { deploymentId: v1 });
    expect(again.statusCode).toBe(409);
    expect((again.json() as { code: string; message: string }).code).toBe("conflict");
    expect((again.json() as { message: string }).message).toContain(`already runs deployment ${v1}'s image`);
    expect(await rowsOf(s.envId)).toHaveLength(rowsAfter);
  }, 150_000);

  it("a deployment that is not this app's, does not exist, never went live, or has lost its image: rollback_target_unusable, each with its own reason", async () => {
    const s = await seedApp();
    const live = await deploy(s, "a");
    const other = await seedApp(s.owner, "proj2");
    const foreign = await seedHistoric(other, await tagOf("a"), "superseded");
    const failed = await seedHistoric(s, await tagOf("b"), "failed");
    const neverServed = await seedHistoric(s, await tagOf("b"), "superseded", { wentLive: false });
    const noImage = await seedHistoric(s, null, "superseded");
    const gone = await seedHistoric(s, `nd-test/rb-${sfx}:not-on-this-server`, "superseded");
    const missing = newId(idPrefixes.deployment);

    await expectRefused(s, { deploymentId: foreign }, 409, "rollback_target_unusable", { reason: "not_in_this_app" });
    await expectRefused(s, { deploymentId: missing }, 409, "rollback_target_unusable", { reason: "not_in_this_app" });
    await expectRefused(s, { deploymentId: failed }, 409, "rollback_target_unusable", { reason: "never_live", status: "failed" });
    await expectRefused(s, { deploymentId: neverServed }, 409, "rollback_target_unusable", { reason: "never_live", status: "superseded" });
    const removed = await expectRefused(s, { deploymentId: noImage }, 409, "rollback_target_unusable", { reason: "image_removed" }, ["deployments list", "deploy it again"]);
    expect(removed.message).toContain("last 10");
    await expectRefused(s, { deploymentId: gone }, 409, "rollback_target_unusable", { reason: "image_missing" });

    expect(await liveIds(s.envId)).toEqual([live]);
    expect(await answer(await hostOf(live), "A")).toMatchObject({ body: "A" });
    const bad = await rollbackReq(s, { deploymentId: "nope" as never });
    expect(bad.statusCode).toBe(400);
  }, 120_000);

  it("a deployment whose image retention removed is refused as image_removed (retention and the rules agree)", async () => {
    const s = await seedApp();
    const v1 = await deploy(s, "a");
    const v2 = await deploy(s, "b");
    await deploy(s, "a");
    await until(async () => (await containersOf(v2, s.appId)).length === 0, "v2 retired");
    // Keep one earlier deployment: v2 stays, v1 goes. A recording stand-in removes nothing, so the other tests' images stay.
    const removed: string[] = [];
    const r = await applyRetention(t.db, { environmentId: s.envId }, { keep: 1, removeImage: async (ref) => { removed.push(ref); } });
    expect(r.clearedDeployments).toEqual([v1]);
    expect((await row(v1)).image).toBeNull();
    await expectRefused(s, { deploymentId: v1 }, 409, "rollback_target_unusable", { reason: "image_removed" });
    // The default skips it and picks the kept one.
    const ok = await rollbackReq(s);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(deploymentSchema.parse(ok.json()).ref).toBe((await row(v2)).ref);
  }, 150_000);

  it("a default target whose image was deleted on the server is skipped for the next one", async () => {
    const { s, v1, v2 } = await aThenB();
    const v3 = await deploy(s, "a"); // live; v2 is the most recent before it
    await until(async () => (await containersOf(v2, s.appId)).length === 0, "v2 retired");
    await removeImage((await row(v2)).image!, { force: true });
    const res = await rollbackReq(s);
    expect(res.statusCode, res.body).toBe(200);
    expect(deploymentSchema.parse(res.json()).ref).toBe((await row(v1)).ref);
    expect((await row(v3)).status).toBe("superseded");
  }, 150_000);
});

describe("dry run", () => {
  it("names the target, its age and ref, and what would be retired, and changes nothing", async () => {
    const { s, v1, v2, host } = await aThenB();
    const slow = await seedStarting(s, await tagOf("b"));
    const rowsBefore = await rowsOf(s.envId);
    const res = await rollbackReq(s, {}, s.owner, { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    const plan = res.json() as { summary: string; wouldDo: { action: string; target: string; detail?: Record<string, unknown> }[]; warnings: string[] };
    const target = await row(v1);
    expect(plan.summary).toContain(`deployment ${v1}`);
    expect(plan.summary).toContain(target.ref);
    expect(plan.summary).toMatch(/went live \d+ (seconds|minutes|hours|days) ago/);
    expect(plan.summary).toContain(`replacing ${v2}`);
    expect(plan.wouldDo[0]!.detail).toMatchObject({ deploymentId: v1, ref: target.ref, image: target.image });
    expect(plan.wouldDo.find((w) => w.action.startsWith("retire"))!.detail).toMatchObject({ deploymentId: v2 });
    expect(plan.warnings.join(" ")).toContain(slow);

    expect(await rowsOf(s.envId)).toEqual(rowsBefore);
    expect(await auditOf("deployment.rollback")).toHaveLength(0);
    expect(await liveIds(s.envId)).toEqual([v2]);
    expect(await answer(host, "B")).toMatchObject({ body: "B" });

    // A dry run is refused for the same reasons as the real thing.
    const refused = await rollbackReq(s, { deploymentId: v2 }, s.owner, { dryRun: true });
    expect(refused.statusCode).toBe(409);
  }, 120_000);
});

describe("permissions", () => {
  it("a viewer cannot roll back, a token needs the rollback scope and the project, and nothing is written for a refusal", async () => {
    const { s } = await aThenB();
    const viewer = await t.signedIn({ organisationId: s.orgId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: s.orgId, projectId: s.projectId, userId: viewer.userId, role: "viewer" });
    const outsider = await t.signedIn({}); // another organisation: its existence must not leak
    const noScope = await t.tokenFor(s.owner, { scopes: ["deploy", "logs:read"] });
    const otherProject = await seedProject(t.db, s.orgId);
    const wrongProject = await t.tokenFor(s.owner, { scopes: ["rollback"], projectIds: [otherProject.id] });
    const rowsBefore = (await rowsOf(s.envId)).length;

    expect((await rollbackReq(s, {}, viewer)).statusCode).toBe(403);
    expect((await rollbackReq(s, {}, viewer, { dryRun: true })).statusCode).toBe(403); // no plan for someone who may not act
    const scope = await rollbackReq(s, {}, noScope);
    expect(scope.statusCode).toBe(403);
    expect((scope.json() as { code: string }).code).toBe("missing_scope");
    expect((await rollbackReq(s, {}, wrongProject)).statusCode).toBe(403);
    expect((await rollbackReq(s, {}, outsider)).statusCode).toBe(404);
    expect((await t.app.inject({ method: "POST", url: `/v1/projects/proj/apps/${s.slug}/rollback`, payload: {} })).statusCode).toBe(401);
    expect(await rowsOf(s.envId)).toHaveLength(rowsBefore);
    expect(await auditOf("deployment.rollback")).toHaveLength(0);
  }, 120_000);
});

describe("the wait", () => {
  it("is bounded: past the limit the caller gets a conflict naming the deployment, and the rollback carries on to live", async () => {
    const { s, v1, host } = await aThenB();
    t.deps.deployTuning = { ...t.deps.deployTuning, waitMs: 100 };
    const res = await rollbackReq(s);
    expect(res.statusCode, res.body).toBe(409);
    const err = res.json() as { code: string; hint: string; detail: { deploymentId: string; status: string; targetDeploymentId: string } };
    expect(err.code).toBe("conflict");
    expect(err.detail).toMatchObject({ targetDeploymentId: v1 });
    expect(["starting", "checking"]).toContain(err.detail.status);
    expect(err.hint).toContain(`deployments get ${err.detail.deploymentId}`);

    await until(async () => (await row(err.detail.deploymentId)).status === "live", "the rollback to finish by itself");
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
    await Promise.allSettled([...rollbacksInFlight]);
  }, 120_000);
});

describe("after a server restart", () => {
  it("a rollback row that was starting is re-queued by the recovery sweep like any deployment, and its deploy run puts the old version live", async () => {
    const { s, v1, v2, host } = await aThenB();
    const created = await createRollbackRow(t.db, { principal: { kind: "session", userId: s.userId, organisationId: s.orgId, isOwner: true }, project: (await t.db.select().from(project).where(eq(project.id, s.projectId)))[0]!, app: (await t.db.select().from(app).where(eq(app.id, s.appId)))[0]!, ip: "127.0.0.1", now: new Date() });
    // The process died right after creating the row: nothing started, no job exists.
    expect(created.row.status).toBe("starting");
    expect(created.choice.target.id).toBe(v1);

    const out = await recoverInterruptedWork({ db: t.db, dataDir: t.deps.config.dataDir, caddyAdminUrl: adminUrl, stopTimeoutSeconds: 2, retention: false });
    expect(out.requeued).toContain(created.row.id);
    const [queued] = await t.db.execute(sql`select type, payload from job where payload->>'deploymentId' = ${created.row.id} and status = 'queued'`).then((r) => r.rows as { type: string; payload: { deploymentId: string } }[]);
    expect(queued).toMatchObject({ type: "deploy", payload: { deploymentId: created.row.id } });

    // What the worker does with that job:
    await runDeploy(ctxFor(), { payload: queued!.payload }, new AbortController().signal);
    expect((await row(created.row.id)).status).toBe("live");
    expect((await row(v2)).status).toBe("superseded");
    expect(await answer(host, "A")).toMatchObject({ body: "A" });
  }, 150_000);
});
