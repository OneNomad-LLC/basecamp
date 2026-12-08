import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { projectNetworkName } from "../src/docker/project-networks.ts";
import { removeServiceObjects, serviceContainerName, serviceNetworkName, serviceVolumeName } from "../src/docker/services.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { ensureBaseConfig } from "../src/proxy/caddy.ts";
import registerProvisionJob from "../src/services/provision.job.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, type Deployable } from "./deploy-seed.ts";

// A Redis service (Valkey) on a real Docker daemon (task 6.3): running on its own network and volume with the spike's settings, a password
// required, unreachable from other networks, never public, its data kept through a memory change and a restart, an attached app that gets
// REDIS_URL and sets and gets a key, and removal of the container and volume. Needs Docker; the first run pulls the Valkey image.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deployments.e2e.test.ts
const VALKEY = "valkey/valkey:9.2.1-alpine3.24";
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
  await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(VALKEY)]);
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
  t.deps.config.hostLevel = 2; // this test is about project networks
  t.deps.config.caddyContainer = caddyName;
  t.deps.config.caddyHttpUrl = `http://127.0.0.1:${httpPort}`;
  registerProvisionJob(t.deps);
  registerBuildJob(t.deps);
  await registerDeployJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `redis-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });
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
  const res = await t.call(routes.servicesCreate, { as: owner, params, body: { kind: "redis", name, ...extra } as never });
  expect(res.statusCode, res.body).toBe(202);
  expect(serviceSchema.parse(res.json()).status).toBe("creating");
  return running(name.toLowerCase());
}
const inspect = (id: string) => docker().getContainer(serviceContainerName(id)).inspect();

/** Runs a shell command in a throwaway container of the Valkey image on `network`, and says how it ended. */
async function inNetwork(network: string, script: string): Promise<{ code: number; out: string }> {
  const c = await docker().createContainer({
    Image: VALKEY, Entrypoint: ["sh", "-c"], Cmd: [script], Tty: true, Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
    // Init: the command is PID 1 otherwise, and a PID 1 cannot be killed by `timeout` from inside.
    HostConfig: { NetworkMode: network, Memory: 128 * 1024 * 1024, Init: true },
  });
  try {
    await c.start();
    const { StatusCode } = await c.wait() as { StatusCode: number };
    return { code: StatusCode, out: String(await c.logs({ stdout: true, stderr: true })).replace(/\r/g, "").trim() };
  } finally {
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}
/** A command with the connection string (the CLI warns about a password on its command line, on stderr: dropped). */
const cli = (network: string, url: string, args: string) => inNetwork(network, `timeout -s KILL 8 valkey-cli --raw -u "${url}" ${args} 2>/dev/null`);

describe("a Redis service", () => {
  it("becomes running on its own network and volume with the spike's settings, needs the password, and nothing outside the network reaches it", async () => {
    const d = await createService("Cache");
    expect(d.kind).toBe("redis");
    expect(d.version).toBe("9");
    expect(d.memoryMb).toBe(128);
    expect(d.connection!.url).toMatch(/^redis:\/\/default:[\w-]{32}@cache:6379$/);
    const password = d.connection!.password;
    const c = await inspect(d.id);
    expect(c.State).toMatchObject({ Running: true });
    expect(c.State.Health?.Status).toBe("healthy");
    expect(c.Config.Image).toBe(VALKEY);
    expect(c.HostConfig).toMatchObject({ Memory: 128 * 1024 * 1024, RestartPolicy: { Name: "unless-stopped" } });
    expect(c.Config.Labels).toMatchObject({ [LABEL_MANAGED]: "true", "dev.nomad-deploy.service": d.id });
    expect(c.Mounts.map((m) => [m.Name, m.Destination])).toEqual([[serviceVolumeName(d.id), "/data"]]);
    expect(Object.keys(c.NetworkSettings.Networks)).toEqual([serviceNetworkName(d.id)]);
    expect(c.NetworkSettings.Networks[serviceNetworkName(d.id)]!.Aliases).toContain("cache");
    expect(Object.values(c.HostConfig.PortBindings ?? {}).flat()).toEqual([]);
    expect(Object.values(c.NetworkSettings.Ports ?? {}).flat().filter(Boolean)).toEqual([]);
    // The password is in the environment (as REDISCLI_AUTH), in neither the command line nor the health check.
    expect(JSON.stringify([c.Config.Cmd, c.Config.Entrypoint, c.Config.Healthcheck])).not.toContain(password);

    const url = d.connection!.url;
    const network = serviceNetworkName(d.id);
    expect(await cli(network, url, "ping")).toEqual({ code: 0, out: "PONG" });
    const cfg = (await cli(network, url, "config get '*' ")).out.split("\n");
    const setting = (k: string) => cfg[cfg.indexOf(k) + 1];
    expect([setting("appendonly"), setting("appendfsync"), setting("maxmemory"), setting("maxmemory-policy")]).toEqual(["yes", "everysec", String(96 * 1024 * 1024), "noeviction"]);
    expect(setting("save")).toBe("3600 1 300 100 60 10000");

    // No password: refused. A wrong one: refused.
    expect((await inNetwork(network, "timeout -s KILL 8 valkey-cli -h cache ping")).out).toMatch(/NOAUTH/);
    expect((await inNetwork(network, "timeout -s KILL 8 valkey-cli -h cache -a wrong ping 2>&1")).out).toMatch(/WRONGPASS/);

    // Another network, which is where every other app and service is: the name does not resolve, and the address does not answer.
    expect((await cli(otherNet, url, "ping")).out).not.toBe("PONG");
    const ip = c.NetworkSettings.Networks[network]!.IPAddress;
    expect((await cli(otherNet, url.replace("@cache:", `@${ip}:`), "ping")).out).not.toBe("PONG");
    expect((await cli(net, url, "ping")).out).not.toBe("PONG");
  }, 240_000);

  it("keeps its keys through a memory change and a restart, on the same volume, and rescales maxmemory", async () => {
    const d = await getService("cache");
    const url = d.connection!.url;
    const network = serviceNetworkName(d.id);
    expect((await cli(network, url, "set kept before")).out).toBe("OK");

    const res = await t.call(routes.servicesUpdate, { as: owner, params: { ...params, service: "cache" }, body: { memoryMb: 256 } });
    expect(res.statusCode, res.body).toBe(202);
    await running("cache");
    expect((await inspect(d.id)).HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect((await cli(network, url, "get kept")).out).toBe("before");
    expect((await cli(network, url, "config get maxmemory")).out.split("\n")[1]).toBe(String(192 * 1024 * 1024));

    // A write just before a restart also survives (the append-only file is synced every second).
    expect((await cli(network, url, "set late after")).out).toBe("OK");
    await sleep(1500);
    expect((await t.call(routes.servicesRestart, { as: owner, params: { ...params, service: "cache" } })).statusCode).toBe(202);
    await running("cache");
    expect((await cli(network, url, "mget kept late")).out).toBe("before\nafter");
  }, 300_000);

  it("is never public: turning it on is refused with the reason, also as a dry run", async () => {
    for (const query of [undefined, { dryRun: true }]) {
      const res = await t.call(routes.servicesPublicAccess, { as: owner, params: { ...params, service: "cache" }, body: { enabled: true }, ...(query && { query }) } as never);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().detail).toEqual({ reason: "never_public" });
      expect(res.json().message).toMatch(/private network/);
    }
    const d = await getService("cache");
    expect(d.publicAccess).toBe(false);
    expect(d.connection!.publicUrl).toBeNull();
    expect(Object.values((await inspect(d.id)).NetworkSettings.Ports ?? {}).flat().filter(Boolean)).toEqual([]);
  }, 60_000);
});

// ---- an attached app -------------------------------------------------------------------------------------------------------------------------

// The Valkey alpine image has valkey-cli and a netcat but no web server, which is all this app needs: it waits for the service, sets a key from
// REDIS_URL, reads it back and serves what it read.
const fixtureScript = [
  `until [ "$(valkey-cli -u "$REDIS_URL" ping 2>/dev/null)" = PONG ]; do sleep 1; done`,
  `valkey-cli -u "$REDIS_URL" set note "written by the app" >/dev/null 2>&1`,
  `v=$(valkey-cli -u "$REDIS_URL" get note 2>/dev/null)`,
  `while true; do printf 'HTTP/1.1 200 OK\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n%s' "\${#v}" "$v" | nc -l -p "$PORT"; done`,
].join("\n");
const fixture = `FROM ${VALKEY}\nENTRYPOINT []\nCOPY app.sh /app.sh\nCMD ["sh", "/app.sh"]\n`;

async function archiveOf(dockerfile: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), `nd-redis-src-${sfx}-`));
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
  it("is deployed with REDIS_URL, on the service's network, and sets and gets a key", async () => {
    const d = await getService("cache");
    const attach = await t.call(routes.servicesAttach, { as: owner, params: { ...params, service: "cache" }, body: { app: "web" } });
    expect(attach.statusCode, attach.body).toBe(201);
    expect(attach.json().attachment.variable).toBe("REDIS_URL");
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
    expect(info.Config.Env.map((e) => e.split("=")[0])).toContain("REDIS_URL");
    expect(Object.keys(info.NetworkSettings.Networks).sort()).toEqual([projectNetworkName(s.project.id), serviceNetworkName(d.id)].sort()); // its project's network, not the shared one
    expect((await cli(serviceNetworkName(d.id), d.connection!.url, "get note")).out).toBe("written by the app");
  }, 360_000);

  it("is deleted with its container, volume and network, and the apps lose it", async () => {
    const d = await getService("cache");
    expect((await t.call(routes.servicesDelete, { as: owner, params: { ...params, service: "cache" }, query: { dryRun: true } })).statusCode).toBe(200);
    expect(await docker().getContainer(serviceContainerName(d.id)).inspect()).toBeTruthy();
    const res = await t.call(routes.servicesDelete, { as: owner, params: { ...params, service: "cache" } });
    expect(res.statusCode, res.body).toBe(200);
    await expect(docker().getContainer(serviceContainerName(d.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    await expect(docker().getVolume(serviceVolumeName(d.id)).inspect()).rejects.toMatchObject({ statusCode: 404 });
    expect((await docker().listNetworks({ filters: { name: [serviceNetworkName(d.id)] } })).filter((n) => n.Name === serviceNetworkName(d.id))).toEqual([]);
    expect((await t.call(routes.servicesGet, { as: owner, params: { ...params, service: "cache" } })).statusCode).toBe(404);
  }, 120_000);
});
