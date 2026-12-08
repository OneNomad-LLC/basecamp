import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as tar from "tar";
import { fillPath } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { environment } from "../src/db/schema.ts";
import registerBuildJob from "../src/build/build.job.ts";
import registerDeployJob from "../src/deploy/deploy.job.ts";
import { containerName } from "../src/deploy/names.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer } from "../src/docker/containers.ts";
import { ensureImagePulled, inspectImage, removeImage } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { ensureBaseConfig, getRoute } from "../src/proxy/caddy.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, type Deployable } from "./deploy-seed.ts";

// Previews with real parts (task 2.9): two branches get two addresses that both answer, production keeps answering and is untouched,
// each environment reads its own variables, and removing a preview leaves no container, route, image or environment. Needs Docker.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deploy.job.test.ts
const BASE = "busybox:1.36";
const t = withTestApp({ config: { sseHeartbeatMs: 300 } });
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-prev-${sfx}`;
const caddyName = `nd-test-prevcaddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const stopWorker = new AbortController();
let worker: Promise<void> | undefined;
let httpPort = 0;
let adminUrl = "";
let owner: Credentials;
let s: Deployable;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address() as { port: number }; srv.close(() => resolve(port)); });
  });
async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
  await ensureNetwork(net);
  const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
  const c = await docker().createContainer({
    name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`],
    ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
    HostConfig: { NetworkMode: net, PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
  });
  await c.start();
  await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy", 30_000);
  await ensureBaseConfig({ adminUrl });

  resetHandlers();
  t.deps.config.caddyAdminUrl = adminUrl;
  t.deps.config.appsNetwork = net;
  t.deps.config.caddyContainer = caddyName;
  t.deps.config.caddyHttpUrl = `http://127.0.0.1:${httpPort}`;
  registerBuildJob(t.deps);
  await registerDeployJob({ ...t.deps, deployTuning: { graceMs: 200 } });
  worker = runWorker({ db: t.db as never, workerId: `prev-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });

  owner = await t.signedInOwner();
  s = await seedDeployable(t.db, owner.organisationId);
}, 180_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  if (s) for (const c of await listContainers({ appId: s.app.id }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  await docker().getContainer(caddyName).remove({ force: true }).catch(() => undefined);
  const images = await docker().listImages({ filters: { reference: [`nomad/${s?.app.id}`] } }).catch(() => []);
  for (const i of images) await removeImage(i.Id, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 120_000);

// The page is whatever GREETING says when the container starts.
const dockerfile = `FROM ${BASE}\nCMD ["sh","-c","mkdir -p /www && echo \\"$GREETING\\" > /www/index.html && exec httpd -f -p $PORT -h /www"]\n`;

async function archive(): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), `nd-prev-src-${sfx}-`));
  dirs.push(dir);
  await writeFile(join(dir, "Dockerfile"), dockerfile);
  const chunks: Buffer[] = [];
  for await (const chunk of tar.create({ gzip: true, cwd: dir, portable: true }, ["Dockerfile"])) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function upload(): Promise<`upl_${string}`> {
  const boundary = "----nd" + randomBytes(6).toString("hex");
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`),
    await archive(), Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await t.app.inject({
    method: "POST", url: fillPath(routes.uploadsCreate.path, { project: s.project.slug, app: s.app.slug }),
    headers: { ...owner.headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload,
  });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

const params = () => ({ project: s.project.slug, app: s.app.slug });
const get = async (id: string) => (await t.call(routes.deploymentsGet, { as: owner, params: { deployment: id as never } })).json();
const finalOf = (id: string) => until(async () => { const d = await get(id); return ["live", "failed", "cancelled", "superseded"].includes(d.status) && d; }, `deployment ${id} to end`, 150_000);
async function deploy(branch: string | null) {
  const res = await t.call(routes.deploymentsCreate, { as: owner, params: params(), body: { uploadId: await upload(), ...(branch === null ? {} : { preview: { branch } }) } });
  expect(res.statusCode, res.body).toBe(202);
  const done = await finalOf(res.json().id);
  expect(done.status, JSON.stringify(done.failure)).toBe("live");
  return done as { id: string; environmentId: string; environmentKind: string; url: string };
}
const hit = (hostname: string) =>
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
const serves = (hostname: string, word: string) => until(async () => (await hit(hostname).catch(() => null))?.body === word && true, `${hostname} to say ${word}`, 15_000);
const setVar = async (kind: "production" | "preview", value: string) =>
  expect((await t.call(routes.envSet, { as: owner, params: { ...params(), kind }, body: { key: "GREETING", value } })).statusCode).toBe(200);

describe("previews with real containers", () => {
  const live: Record<string, { id: string; environmentId: string; host: string }> = {};

  it("two branches and production each serve at their own address with their own variables", async () => {
    await setVar("production", "from-production");
    await setVar("preview", "from-preview");
    const prod = await deploy(null);
    const a = await deploy("feature/a");
    const b = await deploy("Feature B!");
    expect([prod.environmentKind, a.environmentKind, b.environmentKind]).toEqual(["production", "preview", "preview"]);
    expect(new Set([prod.environmentId, a.environmentId, b.environmentId]).size).toBe(3);
    for (const [name, d] of Object.entries({ prod, a, b })) live[name] = { id: d.id, environmentId: d.environmentId, host: await routeHostname(t.db, { appId: s.app.id, environmentId: d.environmentId }) };
    expect(new Set(Object.values(live).map((l) => l.host)).size).toBe(3);
    expect(live.a!.host).toMatch(/^web-proj-feature-a-[0-9a-f]{8}\.203-0-113-10\.sslip\.io$/);
    expect(a.url).toBe(`http://${live.a!.host}`);
    expect(b.url).toBe(`http://${live.b!.host}`);

    await serves(live.prod!.host, "from-production");
    await serves(live.a!.host, "from-preview");
    await serves(live.b!.host, "from-preview");
    // production's live deployment is still the first one: nothing a preview did replaced it
    expect((await get(prod.id)).status).toBe("live");
    // a second deploy of a branch keeps its address and replaces only that preview's version
    const a2 = await deploy("feature/a");
    expect(a2.environmentId).toBe(a.environmentId);
    expect(a2.url).toBe(a.url);
    expect((await get(a.id)).status).toBe("superseded");
    expect((await get(b.id)).status).toBe("live");
    expect((await get(prod.id)).status).toBe("live");
    live.a = { ...live.a!, id: a2.id };
    await serves(live.a.host, "from-preview");

    const list = (await t.call(routes.environmentsList, { as: owner, params: params() })).json().items as { kind: string; branch: string | null; url: string | null; liveDeploymentId: string | null }[];
    expect(list.map((e) => [e.kind, e.branch, e.liveDeploymentId])).toEqual([["production", null, prod.id], ["preview", "feature/a", a2.id], ["preview", "Feature B!", b.id]]);
    expect(list[0]!.url).toBe(`http://${live.prod!.host}`);
    expect((await t.call(routes.appsGet, { as: owner, params: params() })).json().url).toBe(`http://${live.prod!.host}`); // the app's own address is production's
  }, 400_000);

  it("removing a preview leaves no container, route, image or environment, and the others keep serving", async () => {
    const a = live.a!;
    const image = (await t.db.query.deployment.findMany({ where: (d, { eq: is }) => is(d.id, a.id) }))[0]!.image!;
    expect(await inspectImage(image)).toBeTruthy();
    expect(await docker().getContainer(containerName(a.id)).inspect().then(() => true, () => false)).toBe(true);
    expect(await getRoute(a.host, { adminUrl })).not.toBeNull();

    const res = await t.call(routes.environmentsRemove, { as: owner, params: { ...params(), environment: a.environmentId as never } });
    expect(res.statusCode, res.body).toBe(200);

    expect(await docker().getContainer(containerName(a.id)).inspect().then(() => true, () => false)).toBe(false);
    expect((await listContainers({ appId: s.app.id })).map((c) => c.owner?.deploymentId).sort()).toEqual([live.prod!.id, live.b!.id].sort());
    expect(await getRoute(a.host, { adminUrl })).toBeNull();
    expect(await inspectImage(image)).toBeUndefined();
    expect(await t.db.select().from(environment).where(eq(environment.id, a.environmentId))).toHaveLength(0);
    expect((await hit(a.host)).body).not.toBe("from-preview");
    expect((await t.call(routes.deploymentsGet, { as: owner, params: { deployment: a.id as never } })).statusCode).toBe(404);

    await serves(live.prod!.host, "from-production");
    await serves(live.b!.host, "from-preview");
    expect((await get(live.prod!.id)).status).toBe("live");
    // deploying the branch again brings it back at the same address
    const again = await deploy("feature/a");
    expect(again.url).toBe(`http://${a.host}`);
    await serves(a.host, "from-preview");
  }, 400_000);
});
