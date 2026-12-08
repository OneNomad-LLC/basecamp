import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as tar from "tar";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { fillPath } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { routeHostname } from "../src/proxy/address.ts";
import registerBuildJob from "../src/build/build.job.ts";
import registerDeployJob from "../src/deploy/deploy.job.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer } from "../src/docker/containers.ts";
import { ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, type Deployable } from "./deploy-seed.ts";
import { readEvents } from "./sse.ts";

// The whole path with real parts: HTTP upload, create, the job worker, a real image build, a real container,
// a real Caddy, then get, logs and the stream. Needs Docker. About 30 to 60 seconds.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deploy.job.test.ts
const BASE = "busybox:1.36";
const t = withTestApp({ config: { sseHeartbeatMs: 300 } });
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-apps-${sfx}`;
const caddyName = `nd-test-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dirs: string[] = [];
const stopWorker = new AbortController();
let worker: Promise<void> | undefined;
let httpPort = 0;
let owner: Credentials;
let s: Deployable;
let base = "";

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
  const adminUrl = `http://127.0.0.1:${adminPort}`;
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

  // The real jobs, registered the way main.ts does, against this test's Caddy and network.
  resetHandlers();
  t.deps.config.caddyAdminUrl = adminUrl;
  t.deps.config.appsNetwork = net;
  t.deps.config.caddyContainer = caddyName;
  t.deps.config.caddyHttpUrl = `http://127.0.0.1:${httpPort}`; // the switch sends a request through Caddy before it commits
  registerBuildJob(t.deps);
  await registerDeployJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `e2e-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });

  owner = await t.signedInOwner();
  s = await seedDeployable(t.db, owner.organisationId);
  base = await t.listen();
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

async function archiveOf(dockerfile: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), `nd-e2e-src-${sfx}-`));
  dirs.push(dir);
  await writeFile(join(dir, "Dockerfile"), dockerfile);
  const chunks: Buffer[] = [];
  for await (const chunk of tar.create({ gzip: true, cwd: dir, portable: true }, ["Dockerfile"])) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function upload(file: Buffer): Promise<`upl_${string}`> {
  const boundary = "----nd" + randomBytes(6).toString("hex");
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`),
    file, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await t.app.inject({
    method: "POST", url: fillPath(routes.uploadsCreate.path, { project: s.project.slug, app: s.app.slug }),
    headers: { ...owner.headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload,
  });
  expect(res.statusCode).toBe(201);
  return res.json().id;
}

const deploy = async (dockerfile: string) => {
  const res = await t.call(routes.deploymentsCreate, { as: owner, params: { project: s.project.slug, app: s.app.slug }, body: { uploadId: await upload(await archiveOf(dockerfile)) } });
  expect(res.statusCode).toBe(202);
  expect(res.json().status).toBe("queued");
  return res.json().id as string;
};
const get = async (id: string) => (await t.call(routes.deploymentsGet, { as: owner, params: { deployment: id as never } })).json();
const finalOf = (id: string, ms = 120_000) => until(async () => { const d = await get(id); return ["live", "failed", "cancelled", "superseded"].includes(d.status) && d; }, `deployment ${id} to end`, ms);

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

const serve = (word: string) => `FROM ${BASE}\nRUN mkdir /www && echo ${word} > /www/index.html\nCMD ["sh","-c","echo serving ${word}; exec httpd -f -p $PORT -h /www"]\n`;

describe("the whole path", () => {
  it("uploads, creates, builds, starts, goes live, and the logs and the stream tell the story", async () => {
    const id = await deploy(serve("one"));
    // Follow it the way the CLI will: the stream ends when the deployment does.
    const stream = await fetch(`${base}/v1/deployments/${id}/logs/stream`, { headers: owner.headers });
    const events = await readEvents(stream);
    expect(events.at(-1)).toEqual({ event: "end", data: { reason: "finished" } });
    const lines = events.filter((e) => e.event === "log").map((e) => (e.data as { line: string }).line);
    expect(lines.join("\n")).toContain("Build started.");
    expect(lines.join("\n")).toContain("Traffic for");

    const d = await finalOf(id);
    expect(d.status).toBe("live");
    expect(deploymentSchema.safeParse(d).error?.issues).toBeUndefined();
    expect(d.steps.map((x: { status: string }) => x.status)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(d.image).toBe(`nomad/${s.app.id}:${id}`);
    expect(d.failure).toBeNull();

    const stored = (await t.call(routes.deploymentsLogs, { as: owner, params: { deployment: id as never }, query: {} })).json().lines;
    expect(stored.map((l: { line: string }) => l.line)).toEqual(lines);

    const host = await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id });
    expect(await until(async () => (await hit(host).catch(() => null))?.body === "one" && true, "the address to answer", 15_000)).toBe(true);

    // Runtime logs of the live container.
    const runtime = await until(async () => {
      const r = await t.call(routes.appsLogs, { as: owner, params: { project: s.project.slug, app: s.app.slug }, query: {} });
      return r.statusCode === 200 && r.json().lines.length > 0 && r;
    }, "runtime log lines", 15_000);
    expect(runtime.json().lines[0].line).toBe("serving one");
    const rt = await fetch(`${base}/v1/projects/${s.project.slug}/apps/${s.app.slug}/logs/stream`, { headers: owner.headers });
    const first = await readEvents(rt, (e) => e.event === "log");
    expect((first[0]!.data as { line: string }).line).toBe("serving one");

    // A second deployment supersedes the first.
    const id2 = await deploy(serve("two"));
    const second = await finalOf(id2);
    expect(second.status).toBe("live");
    expect((await finalOf(id)).status).toBe("superseded");
    const all = (await t.call(routes.deploymentsList, { as: owner, params: { project: s.project.slug, app: s.app.slug }, query: {} })).json();
    expect(all.items.map((x: { id: string }) => x.id)).toEqual([id2, id]);
  }, 150_000);

  it("a deployment that cannot start fails with a diagnosis, the old version keeps serving, and the stream ends failed", async () => {
    const live = (await t.call(routes.deploymentsList, { as: owner, params: { project: s.project.slug, app: s.app.slug }, query: { status: "live" } })).json().items[0];
    const id = await deploy(`FROM ${BASE}\nCMD ["sh","-c","echo 'fatal: cannot read config file'; exit 3"]\n`);
    const stream = await fetch(`${base}/v1/deployments/${id}/logs/stream`, { headers: owner.headers });
    const events = await readEvents(stream);
    expect(events.at(-1)).toEqual({ event: "end", data: { reason: "failed" } });
    const d = await finalOf(id);
    expect(d.status).toBe("failed");
    expect(deploymentSchema.safeParse(d).error?.issues).toBeUndefined();
    expect(d.failure.step).toBe("health_check");
    expect(d.failure.lastLines.join("\n")).toContain("cannot read config file");
    expect(d.failure.kind).toBe("exited_early");
    expect(d.failure.servingDeploymentId).toBe(live.id);
    console.log("REAL FAILED DEPLOYMENT", JSON.stringify(d, null, 2));
    expect((await get(live.id)).status).toBe("live");
  }, 150_000);

  it("cancels a build in progress: cancelled, stream ends cancelled, the live version stays", async () => {
    const live = (await t.call(routes.deploymentsList, { as: owner, params: { project: s.project.slug, app: s.app.slug }, query: { status: "live" } })).json().items[0];
    const id = await deploy(`FROM ${BASE}\nRUN sleep 120\nCMD ["true"]\n`);
    await until(async () => (await get(id)).status === "building", "the build to start", 60_000);
    const stream = fetch(`${base}/v1/deployments/${id}/logs/stream`, { headers: owner.headers }).then((r) => readEvents(r));
    const res = await t.call(routes.deploymentsCancel, { as: owner, params: { deployment: id as never } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("cancelled");
    expect((await stream).at(-1)).toEqual({ event: "end", data: { reason: "cancelled" } });
    await sleep(1000); // the build job notices the abort and must not overwrite the answer
    const d = await get(id);
    expect(d.status).toBe("cancelled");
    expect(d.failure.kind).toBe("cancelled");
    expect((await get(live.id)).status).toBe("live");
  }, 150_000);
});
