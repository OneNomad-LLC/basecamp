import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as tar from "tar";
import { serviceDetailSchema, serviceSchema } from "@onenomad/schema/entities/service";
import { fillPath } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import registerBuildJob from "../src/build/build.job.ts";
import registerDeployJob from "../src/deploy/deploy.job.ts";
import { service } from "../src/db/schema.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer } from "../src/docker/containers.ts";
import { ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { LABEL_MANAGED, testRunLabels } from "../src/docker/labels.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { removeServiceObjects, serviceContainerName, serviceNetworkName, serviceVolumeName } from "../src/docker/services.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import registerProvisionJob from "../src/services/provision.job.ts";
import { readCredentials } from "../src/services/env.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, type Deployable } from "./deploy-seed.ts";
import { slowIt } from "./slow.ts";

// Data services on a real Docker daemon (task 6.2): a service becomes running on its own network and volume, is not reachable from outside, keeps its
// data across a memory change and a restart, uses the right volume path for its major, can be published with TLS, goes away completely, and an app
// that is attached gets DATABASE_URL and can write to it. Needs Docker; the first run pulls two Postgres images.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deployments.e2e.test.ts
const PG = "postgres:18.7-alpine";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-apps-${sfx}`;
const otherNet = `nd-test-other-${sfx}`;
const caddyName = `nd-test-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stopWorker = new AbortController();
const dirs: string[] = [];
let worker: Promise<void> | undefined;
let httpPort = 0;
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
    await sleep(500);
  }
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(PG)]);
  await ensureNetwork(net);
  await ensureNetwork(otherNet);
  const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
  const c = await docker().createContainer({
    name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`],
    Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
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
  registerProvisionJob(t.deps);
  registerBuildJob(t.deps);
  await registerDeployJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `svc-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });
  owner = await t.signedInOwner();
  s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
}, 240_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  for (const row of await t.db.select({ id: service.id }).from(service).catch(() => [])) await removeServiceObjects(row.id).catch(() => undefined);
  if (s) for (const c of await listContainers({ appId: s.app.id }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  await docker().getContainer(caddyName).remove({ force: true }).catch(() => undefined);
  for (const i of await docker().listImages({ filters: { reference: [`nomad/${s?.app.id}`] } }).catch(() => [])) await removeImage(i.Id, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  await removeNetwork(otherNet).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 120_000);

const params = { project: "shop" };
const getService = async (ref: string) => serviceDetailSchema.parse((await t.call(routes.servicesGet, { as: owner, params: { ...params, service: ref } })).json());
const running = (ref: string, ms = 150_000) => until(async () => { const d = await getService(ref); if (d.status === "failed") throw new Error(`${ref} failed: ${d.statusReason}`); return d.status === "running" && d; }, `${ref} to run`, ms);
async function createService(name: string, extra: Record<string, unknown> = {}) {
  const res = await t.call(routes.servicesCreate, { as: owner, params, body: { kind: "postgres", name, ...extra } as never });
  expect(res.statusCode, res.body).toBe(202);
  expect(serviceSchema.parse(res.json()).status).toBe("creating");
  return running(name.toLowerCase());
}
const inspect = (id: string) => docker().getContainer(serviceContainerName(id)).inspect();

/** Runs a shell command in a throwaway container of the Postgres image on `network`, and says how it ended. */
async function inNetwork(network: string, script: string): Promise<{ code: number; out: string }> {
  const c = await docker().createContainer({
    Image: PG, Entrypoint: ["sh", "-c"], Cmd: [script], Tty: true, Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
    HostConfig: { NetworkMode: network, Memory: 128 * 1024 * 1024 },
  });
  try {
    await c.start();
    const { StatusCode } = await c.wait() as { StatusCode: number };
    return { code: StatusCode, out: String(await c.logs({ stdout: true, stderr: true })).replace(/\r/g, "").trim() };
  } finally {
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}
const psql = (network: string, url: string, sql: string) => inNetwork(network, `psql "${url}" -v ON_ERROR_STOP=1 -Atc "${sql}"`);

describe("a Postgres service", () => {
  it("becomes running on its own network and volume, answers its apps, and nothing outside the network reaches it", async () => {
    const d = await createService("Main");
    const c = await inspect(d.id);
    expect(c.State).toMatchObject({ Running: true });
    expect(c.State.Health?.Status).toBe("healthy");
    expect(c.HostConfig).toMatchObject({ Memory: 256 * 1024 * 1024, RestartPolicy: { Name: "unless-stopped" } });
    expect(c.Config.Labels).toMatchObject({ [LABEL_MANAGED]: "true", "dev.nomad-deploy.service": d.id });
    expect(c.Mounts.map((m) => [m.Name, m.Destination])).toEqual([[serviceVolumeName(d.id), "/var/lib/postgresql"]]);
    expect(Object.keys(c.NetworkSettings.Networks)).toEqual([serviceNetworkName(d.id)]);
    expect(c.NetworkSettings.Networks[serviceNetworkName(d.id)]!.Aliases).toContain("main");
    // Never published: no port binding of any kind.
    expect(Object.values(c.HostConfig.PortBindings ?? {}).flat()).toEqual([]);
    expect(Object.values(c.NetworkSettings.Ports ?? {}).flat().filter(Boolean)).toEqual([]);

    const url = d.connection!.url;
    const network = serviceNetworkName(d.id);
    expect(await psql(network, url, "select 'ok'")).toEqual({ code: 0, out: "ok" });
    // The spike's settings for 256 MiB, and TLS on.
    expect((await psql(network, url, "select current_setting('shared_buffers') || ' ' || current_setting('max_connections') || ' ' || current_setting('ssl')")).out).toBe("64MB 50 on");
    // Inside the private network a password is enough (an attached app need not use TLS); a wrong one is refused.
    expect((await psql(network, `${url}?sslmode=disable`, "select 1")).code).toBe(0);
    expect((await psql(network, url.replace(/:[^:@]+@/, ":wrong@"), "select 1")).code).not.toBe(0);

    // Another network, which is where every other app and service is: the name does not resolve, and the address does not answer.
    expect((await psql(otherNet, `${url}?connect_timeout=3`, "select 1")).code).not.toBe(0);
    const ip = c.NetworkSettings.Networks[network]!.IPAddress;
    expect((await psql(otherNet, url.replace("@main:", `@${ip}:`) + "?connect_timeout=3", "select 1")).code).not.toBe(0);
    // The apps' own network, where Caddy and every app is, is no different.
    expect((await psql(net, `${url}?connect_timeout=3`, "select 1")).code).not.toBe(0);
  }, 240_000);

  it("keeps its data through a memory change and a restart, on the same volume", async () => {
    const d = await getService("main");
    const url = d.connection!.url;
    const network = serviceNetworkName(d.id);
    expect((await psql(network, url, "create table if not exists kept(v text); insert into kept values ('before')")).code).toBe(0);

    const res = await t.call(routes.servicesUpdate, { as: owner, params: { ...params, service: "main" }, body: { memoryMb: 512 } });
    expect(res.statusCode, res.body).toBe(202);
    await running("main");
    expect((await inspect(d.id)).HostConfig.Memory).toBe(512 * 1024 * 1024);
    expect((await psql(network, url, "select string_agg(v, ',') from kept")).out).toBe("before");
    expect((await psql(network, url, "select current_setting('shared_buffers')")).out).toBe("128MB");

    expect((await t.call(routes.servicesRestart, { as: owner, params: { ...params, service: "main" } })).statusCode).toBe(202);
    await running("main");
    expect((await psql(network, url, "select string_agg(v, ',') from kept")).out).toBe("before");
  }, 300_000);

  it("mounts the volume where the major version wants it: the data folder itself for 16", async () => {
    const d = await createService("Old", { version: "16" });
    expect(d.version).toBe("16");
    expect((await inspect(d.id)).Mounts.map((m) => m.Destination)).toEqual(["/var/lib/postgresql/data"]);
    expect((await psql(serviceNetworkName(d.id), d.connection!.url, "show server_version")).out).toMatch(/^16\./);
  }, 300_000);

  slowIt("runs pgvector's image with the vector extension made when asked for it, and keeps it through a restart", async () => {
    await ensureImagePulled("pgvector/pgvector:0.8.7-pg17-bookworm");
    const d = await createService("Vectors", { version: "17", extensions: ["vector"] });
    expect(d.extensions).toEqual(["vector"]);
    expect((await inspect(d.id)).Config.Image).toBe("pgvector/pgvector:0.8.7-pg17-bookworm");
    const url = d.connection!.url;
    const network = serviceNetworkName(d.id);
    expect((await psql(network, url, "select extversion from pg_extension where extname = 'vector'")).out).toBe("0.8.7");
    // An app's migration that makes it again, and one that just uses the type, both work.
    const used = await psql(network, url, "set client_min_messages = warning; create extension if not exists vector; create table items(e vector(3)); insert into items values ('[1,2,3]'); select e <-> '[1,2,4]' from items");
    expect(used.code, used.out).toBe(0);
    expect(used.out.split("\n").at(-1)).toBe("1"); // the distance, after the tags of the commands before it
    expect((await t.call(routes.servicesRestart, { as: owner, params: { ...params, service: "vectors" } })).statusCode).toBe(202);
    await running("vectors");
    expect((await psql(network, url, "select count(*) from items")).out).toBe("1");
  }, 300_000);

  it("is published only when the owner says so, then needs TLS from outside, and unpublishes again", async () => {
    const d = await getService("main");
    const creds = readCredentials((await t.db.select().from(service).where(eq(service.slug, "main")))[0]!.credentials, t.deps.key);
    const connect = async (ssl: false | { rejectUnauthorized: false }, port: number) => {
      const client = new pg.Client({ host: "127.0.0.1", port, user: creds.user, password: creds.password, database: creds.database, ssl, connectionTimeoutMillis: 5000 });
      try { await client.connect(); return (await client.query("select 1 as one")).rows[0].one as number; } finally { await client.end().catch(() => undefined); }
    };

    const on = await t.call(routes.servicesPublicAccess, { as: owner, params: { ...params, service: "main" }, body: { enabled: true } });
    expect(on.statusCode, on.body).toBe(202);
    const withPort = await running("main");
    const port = Number(new URL(withPort.connection!.publicUrl!).port);
    expect(withPort.connection!.publicUrl).toMatch(/sslmode=require$/);
    const published = (await inspect(d.id)).NetworkSettings.Ports["5432/tcp"]!;
    expect(published.map((p) => p.HostPort)).toContain(String(port));

    expect(await connect({ rejectUnauthorized: false }, port)).toBe(1); // with TLS: in
    await expect(connect(false, port)).rejects.toThrow(/pg_hba|SSL|encryption/i); // without: refused
    expect((await psql(serviceNetworkName(d.id), d.connection!.url, "select 1")).code).toBe(0); // the private network still works as before

    expect((await t.call(routes.servicesPublicAccess, { as: owner, params: { ...params, service: "main" }, body: { enabled: false } })).statusCode).toBe(202);
    const closed = await running("main");
    expect(closed.connection!.publicUrl).toBeNull();
    expect(Object.values((await inspect(d.id)).NetworkSettings.Ports ?? {}).flat().filter(Boolean)).toEqual([]);
    await expect(connect({ rejectUnauthorized: false }, port)).rejects.toThrow();
  }, 300_000);
});

// ---- an attached app -------------------------------------------------------------------------------------------------------------------------

// Postgres's own alpine image has psql and a netcat but no web server, which is all this app needs: it waits for the database, writes a row,
// reads it back and serves what it read.
const fixtureScript = [
  `until psql "$DATABASE_URL" -qAtc 'select 1' >/dev/null 2>&1; do sleep 1; done`,
  `psql "$DATABASE_URL" -q -c 'create table if not exists notes(v text)' -c "insert into notes values ('written by the app')"`,
  `v=$(psql "$DATABASE_URL" -Atc 'select v from notes limit 1')`,
  `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "\${#v}" "$v" | nc -l -p "$PORT"; done`,
].join("\n");
const fixture = `FROM ${PG}\nENTRYPOINT []\nCOPY app.sh /app.sh\nCMD ["sh", "/app.sh"]\n`;

async function archiveOf(dockerfile: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), `nd-svc-src-${sfx}-`));
  dirs.push(dir);
  await writeFile(join(dir, "Dockerfile"), dockerfile);
  await writeFile(join(dir, "app.sh"), fixtureScript);
  const chunks: Buffer[] = [];
  for await (const chunk of tar.create({ gzip: true, cwd: dir, portable: true }, ["Dockerfile", "app.sh"])) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}
async function upload(file: Buffer): Promise<string> {
  const boundary = "----nd" + randomBytes(6).toString("hex");
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`),
    file, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await t.app.inject({ method: "POST", url: fillPath(routes.uploadsCreate.path, { project: s.project.slug, app: s.app.slug }), headers: { ...owner.headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
  expect(res.statusCode).toBe(201);
  return res.json().id;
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

describe("an attached app", () => {
  it("is deployed with DATABASE_URL, on the service's network, and writes to and reads from its database", async () => {
    const d = await getService("main");
    const attach = await t.call(routes.servicesAttach, { as: owner, params: { ...params, service: "main" }, body: { app: "web" } });
    expect(attach.statusCode, attach.body).toBe(201);
    const dep = await t.call(routes.deploymentsCreate, { as: owner, params: { project: "shop", app: "web" }, body: { uploadId: await upload(await archiveOf(fixture)) } as never });
    expect(dep.statusCode, dep.body).toBe(202);
    const id = dep.json().id as string;
    const done = await until(async () => {
      const r = (await t.call(routes.deploymentsGet, { as: owner, params: { deployment: id as never } })).json();
      return ["live", "failed", "cancelled", "superseded"].includes(r.status) && r;
    }, "the deployment to end", 240_000);
    expect(done.status, JSON.stringify(done.failure)).toBe("live");

    const host = await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id });
    expect(await until(async () => (await hit(host).catch(() => null))?.body === "written by the app" && true, "the app to answer with what it read", 30_000)).toBe(true);

    const [app] = await listContainers({ appId: s.app.id, deploymentId: id });
    const info = await docker().getContainer(app!.id).inspect();
    expect(info.Config.Env.map((e) => e.split("=")[0])).toContain("DATABASE_URL");
    expect(Object.keys(info.NetworkSettings.Networks).sort()).toEqual([net, serviceNetworkName(d.id)].sort());
    expect((await psql(serviceNetworkName(d.id), d.connection!.url, "select count(*) from notes")).out).toBe("1");
  }, 360_000);

  it("is deleted with its container, volume and network, and the apps lose it", async () => {
    const d = await getService("main");
    expect((await t.call(routes.servicesDelete, { as: owner, params: { ...params, service: "main" }, query: { dryRun: true } })).statusCode).toBe(200);
    expect(await docker().getContainer(serviceContainerName(d.id)).inspect()).toBeTruthy();
    const res = await t.call(routes.servicesDelete, { as: owner, params: { ...params, service: "main" } });
    expect(res.statusCode, res.body).toBe(200);
    await expect(docker().getContainer(serviceContainerName(d.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    await expect(docker().getVolume(serviceVolumeName(d.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    expect((await docker().listNetworks({ filters: { name: [serviceNetworkName(d.id)] } })).filter((n) => n.Name === serviceNetworkName(d.id))).toEqual([]);
    expect((await t.call(routes.servicesGet, { as: owner, params: { ...params, service: "main" } })).statusCode).toBe(404);
  }, 120_000);
});
