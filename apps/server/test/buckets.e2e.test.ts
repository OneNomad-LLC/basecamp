import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as tar from "tar";
import { bucketAttachedSchema, bucketDetailSchema, bucketSchema } from "@onenomad/schema/entities/bucket";
import { fillPath } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import registerBuildJob from "../src/build/build.job.ts";
import { adminTokenOf } from "../src/buckets/garage.ts";
import { GARAGE_REGION } from "../src/buckets/garage-ops.ts";
import registerProvisionBucketJob from "../src/buckets/provision.job.ts";
import { s3Fetch, type S3Credentials } from "../src/buckets/sigv4.ts";
import { s3HostnameFor } from "../src/buckets/view.ts";
import { bucket as bucketTable, envVar, server as serverTable } from "../src/db/schema.ts";
import registerDeployJob, { defaultReach } from "../src/deploy/deploy.job.ts";
import { docker } from "../src/docker/client.ts";
import { listContainers, removeContainer } from "../src/docker/containers.ts";
import { garageAddress, garageNames, garageState, GARAGE_IMAGE, removeGarageObjects } from "../src/docker/garage.ts";
import { ensureImagePulled, removeImage } from "../src/docker/images.ts";
import { LABEL_MANAGED, testRunLabels } from "../src/docker/labels.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { HELPER_IMAGE } from "../src/docker/volumes.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { ensureBaseConfig, getS3Hostname } from "../src/proxy/caddy.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, type Deployable } from "./deploy-seed.ts";

// Buckets against a real Docker daemon and a real Garage (task 6.5): the first bucket starts Garage (pinned, limited, never published beyond loopback), an
// attached app in its own container writes an object with an S3 client (the fixture's own SigV4, the same file the server uses) through the public name and
// reads it back, a presigned URL the app makes works from outside through Caddy, a public bucket's objects are readable by anyone at /public/<bucket>/<key>
// and a private one's are not, the CORS rule follows the attachments, an app container reaches the public name (the hairpin), and deleting empties and removes.
// Needs Docker; the first run pulls Garage.
const CADDY_IMAGE = "caddy:2.11.2-alpine"; // keep in step with deployments.e2e.test.ts
const NODE_IMAGE = "node:24.23.0-bookworm-slim"; // the server's own base image: already on any machine that built it
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const suffix = `bk${sfx}`;
const net = `nd-test-apps-${sfx}`;
const caddyName = `nd-test-caddy-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stopWorker = new AbortController();
const dirs: string[] = [];
let worker: Promise<void> | undefined;
let httpPort = 0;
let owner: Credentials;
let s: Deployable;
/** An address of this machine that a container reaches Caddy's published port at. Undefined where none does. */
let lanIp: string | undefined;
/** The storage's name and the app's, as the platform makes them from the server's address. */
let s3Host = "";
let appHost = "";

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

/** Runs a shell command in a throwaway busybox on `network`, and says how it ended. */
async function inNetwork(network: string, script: string): Promise<{ code: number; out: string }> {
  await ensureImagePulled(HELPER_IMAGE);
  const c = await docker().createContainer({
    Image: HELPER_IMAGE, Entrypoint: ["sh", "-c"], Cmd: [script], Tty: true, Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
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

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  const adminUrl = `http://127.0.0.1:${adminPort}`;
  await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(GARAGE_IMAGE), ensureImagePulled(HELPER_IMAGE)]);
  await ensureNetwork(net);
  const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
  // Caddy's HTTP port is published on every interface of the host, as a server's port 80 is: the hairpin below goes through the host's own address.
  const c = await docker().createContainer({
    name: caddyName, Image: CADDY_IMAGE, Cmd: ["sh", "-c", `echo '${config}' > /c.json && exec caddy run --config /c.json`],
    Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
    ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
    HostConfig: { NetworkMode: net, PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "0.0.0.0", HostPort: String(httpPort) }] } },
  });
  await c.start();
  await until(() => fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false), "Caddy", 30_000);
  await ensureBaseConfig({ adminUrl });

  // An address of this machine at which a container on the apps network reaches Caddy: any answer from Caddy counts.
  const candidates = Object.values(networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")).map((i) => i!.address);
  for (const ip of candidates) {
    const r = await inNetwork(net, `wget -S -T 3 -O- http://${ip}:${httpPort}/ 2>&1`);
    if (/HTTP\/1\.[01] \d{3}/.test(r.out)) { lanIp = ip; break; }
  }

  resetHandlers();
  Object.assign(t.deps.config, { caddyAdminUrl: adminUrl, appsNetwork: net, caddyContainer: caddyName, caddyHttpUrl: `http://127.0.0.1:${httpPort}`, garageSuffix: suffix });
  registerProvisionBucketJob(t.deps);
  registerBuildJob(t.deps);
  await registerDeployJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `bk-${sfx}`, pollIntervalMs: 200, concurrency: 4, groupLimits: { build: 2 }, signal: stopWorker.signal });
  owner = await t.signedInOwner();
  s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  // The server's address decides the storage name: this machine's, so that `s3.<address with dashes>.sslip.io` resolves to it for real.
  if (lanIp) await t.db.update(serverTable).set({ address: lanIp }).where(eq(serverTable.organisationId, owner.organisationId));
  s3Host = (await s3HostnameFor(t.db, owner.organisationId))!;
  appHost = await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id });
}, 300_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  if (s) for (const c of await listContainers({ appId: s.app.id }).catch(() => [])) await removeContainer(c.id, { force: true }).catch(() => undefined);
  await removeGarageObjects(suffix).catch(() => undefined);
  await docker().getContainer(caddyName).remove({ force: true }).catch(() => undefined);
  for (const i of await docker().listImages({ filters: { reference: [`nomad/${s?.app.id}`] } }).catch(() => [])) await removeImage(i.Id, { force: true }).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 120_000);

const params = { project: "shop" };
const getBucket = async (ref: string) => bucketDetailSchema.parse((await t.call(routes.bucketsGet, { as: owner, params: { ...params, bucket: ref } })).json());
const running = (ref: string, ms = 240_000) => until(async () => { const d = await getBucket(ref); if (d.status === "failed") throw new Error(`${ref} failed: ${d.statusReason}`); return d.status === "running" && d; }, `${ref} to run`, ms);
async function createBucket(name: string, extra: Record<string, unknown> = {}) {
  const res = await t.call(routes.bucketsCreate, { as: owner, params, body: { name, ...extra } as never });
  expect(res.statusCode, res.body).toBe(202);
  expect(bucketSchema.parse(res.json()).status).toBe("creating");
  return running(name);
}
const garageUrls = () => garageAddress(suffix, net, defaultReach()).then((a) => a!);
/** A request to Caddy as a browser would send it: the name in the Host header (with the port, when a signature covers one), on Caddy's published port. */
const hit = (hostHeader: string, path: string, o: { method?: string; headers?: Record<string, string> } = {}) =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, path, method: o.method ?? "GET", headers: { host: hostHeader, ...o.headers }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("timeout")));
    req.end();
  });
/** The test's own S3 client, straight at Garage's S3 port with a key an attachment was given. */
const s3 = async (c: { accessKeyId: string; secretAccessKey: string }, method: "GET" | "PUT" | "DELETE", path: string, body?: string) => {
  const creds: S3Credentials = { accessKeyId: c.accessKeyId, secret: c.secretAccessKey, region: GARAGE_REGION };
  return s3Fetch((await garageUrls()).s3Url, creds, { method, path, ...(body === undefined ? {} : { body }) });
};
const publicRead = (alias: string, rest: string) => hit(s3Host, rest.replace("{b}", alias));

describe("the first bucket", () => {
  it("starts Garage: pinned, limited, on the apps network, published nowhere but loopback; the second bucket reuses it", async () => {
    expect(await garageState(suffix)).toBeUndefined();
    const dry = await t.call(routes.bucketsCreate, { as: owner, params, body: { name: "uploads" } as never, query: { dryRun: true } });
    expect(dry.json().wouldDo.map((w: { action: string }) => w.action)).toEqual(["start storage", "create bucket"]);

    const b = await createBucket("uploads");
    expect(b.status).toBe("running");
    const names = garageNames(suffix);
    const c = await docker().getContainer(names.container).inspect();
    expect(c.State).toMatchObject({ Running: true });
    expect(c.Config.Image).toBe(GARAGE_IMAGE);
    expect(c.HostConfig).toMatchObject({ Memory: 256 * 1024 * 1024, RestartPolicy: { Name: "unless-stopped" }, Privileged: false });
    expect(Object.keys(c.NetworkSettings.Networks)).toEqual([net]);
    expect(c.Mounts.map((m) => [m.Name, m.Destination]).sort()).toEqual([[names.data, "/var/lib/garage/data"], [names.meta, "/var/lib/garage/meta"]].sort());
    // The admin port is never on a public interface: no binding, or (when the server is outside Docker) loopback only.
    for (const bindings of Object.values(c.HostConfig.PortBindings ?? {})) for (const x of bindings as { HostIp: string }[]) expect(x.HostIp).toBe("127.0.0.1");
    const a = await garageUrls();
    expect((await fetch(`${a.adminUrl}/health`)).status).toBe(200);
    expect((await fetch(`${a.adminUrl}/v2/GetClusterStatus`)).status).toBe(403); // the admin API wants its token
    // The storage's name is in Caddy, ready for a certificate like an app's.
    expect(await getS3Hostname({ adminUrl: t.deps.config.caddyAdminUrl })).toBe(s3Host);

    await createBucket("media", { public: true, maxSizeMb: 50 });
    expect((await docker().getContainer(names.container).inspect()).Id).toBe(c.Id);
  }, 360_000);
});

describe("an attached app", () => {
  const tinyApp = [
    `import { createServer } from "node:http";`,
    `import { presignUrl, s3Fetch } from "./sigv4.ts";`,
    `const e = process.env;`,
    `const endpoint = e.E2E_ENDPOINT || e.S3_ENDPOINT;`,
    `const creds = { accessKeyId: e.S3_ACCESS_KEY_ID, secret: e.S3_SECRET_ACCESS_KEY, region: e.S3_REGION };`,
    `let readBack = "not yet";`,
    `async function work() {`,
    `  for (;;) {`,
    `    try {`,
    `      const put = await s3Fetch(endpoint, creds, { method: "PUT", path: "/" + e.S3_BUCKET + "/hello.txt", body: "written by the app" });`,
    `      if (put.status !== 200) throw new Error("put " + put.status);`,
    `      readBack = await (await s3Fetch(endpoint, creds, { method: "GET", path: "/" + e.S3_BUCKET + "/hello.txt" })).text();`,
    `      const media = { accessKeyId: e.MEDIA_ACCESS_KEY_ID, secret: e.MEDIA_SECRET_ACCESS_KEY, region: e.MEDIA_REGION };`,
    `      const m = await s3Fetch(endpoint, media, { method: "PUT", path: "/" + e.MEDIA_BUCKET + "/logo.txt", body: "a public file" });`,
    `      if (m.status !== 200) throw new Error("media put " + m.status);`,
    `      return;`,
    `    } catch (err) { readBack = "error: " + err.message; await new Promise((r) => setTimeout(r, 1000)); }`,
    `  }`,
    `}`,
    `work();`,
    `createServer((req, res) => {`,
    `  const u = new URL(req.url, "http://x");`,
    `  if (u.pathname === "/presign") return void res.end(presignUrl(endpoint, creds, { method: "GET", path: "/" + e.S3_BUCKET + "/hello.txt", expiresSeconds: 300 }));`,
    `  if (u.pathname === "/env") { res.setHeader("content-type", "application/json"); return void res.end(JSON.stringify(Object.fromEntries(Object.entries(e).filter(([k]) => /^(S3_|MEDIA_|AWS_)/.test(k) && !/SECRET/.test(k) && !k.endsWith("ACCESS_KEY_ID"))))); }`,
    `  res.end(readBack);`,
    `}).listen(Number(e.PORT || 3000));`,
  ].join("\n");

  async function archive(): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), `nd-bk-src-${sfx}-`));
    dirs.push(dir);
    await writeFile(join(dir, "Dockerfile"), `FROM ${NODE_IMAGE}\nWORKDIR /app\nCOPY sigv4.ts app.ts ./\nCMD ["node", "app.ts"]\n`);
    await writeFile(join(dir, "app.ts"), tinyApp);
    await writeFile(join(dir, "sigv4.ts"), await readFile(new URL("../src/buckets/sigv4.ts", import.meta.url), "utf8")); // the app's "S3 library"
    const chunks: Buffer[] = [];
    for await (const chunk of tar.create({ gzip: true, cwd: dir, portable: true }, ["Dockerfile", "app.ts", "sigv4.ts"])) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }
  async function upload(file: Buffer): Promise<string> {
    const boundary = "----nd" + randomBytes(6).toString("hex");
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tar.gz"\r\nContent-Type: application/gzip\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const res = await t.app.inject({ method: "POST", url: fillPath(routes.uploadsCreate.path, { project: s.project.slug, app: s.app.slug }), headers: { ...owner.headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload });
    expect(res.statusCode).toBe(201);
    return res.json().id;
  }

  it("reaches the storage's public name from inside a container on the apps network (the hairpin)", async () => {
    if (!lanIp) return console.warn("hairpin: no address of this machine answers from a container; skipped");
    const dns = await inNetwork(net, `nslookup ${s3Host} 2>&1`);
    expect(dns.out).toContain(lanIp); // sslip.io hands back the server's own address
    // The S3 name through the host's published port, then Caddy, then Garage: anonymous, so Garage's own refusal comes back.
    const r = await inNetwork(net, `wget -S -T 5 -O- http://${s3Host}:${httpPort}/nothing 2>&1`);
    expect(r.out).toMatch(/HTTP\/1\.1 403/);
  }, 120_000);

  it("is given the endpoint, region, bucket and keys, writes and reads an object with an S3 client, and the CORS rule lets its pages in", async () => {
    const a = bucketAttachedSchema.parse((await t.call(routes.bucketsAttach, { as: owner, params: { ...params, bucket: "uploads" }, body: { app: "web" } as never })).json());
    expect(a.variables).toContain("S3_ENDPOINT");
    bucketAttachedSchema.parse((await t.call(routes.bucketsAttach, { as: owner, params: { ...params, bucket: "media" }, body: { app: "web", prefix: "MEDIA" } as never })).json());
    // The injected name has no port (Caddy is on 80 on a server, not here), so the app is told the one it writes to: the public name with Caddy's test port. Without
    // a usable address of this machine, Garage's own name on the apps network stands in and the hairpin test above was skipped.
    const endpoint = lanIp ? `http://${s3Host}:${httpPort}` : `http://${garageNames(suffix).container}:3900`;
    await t.db.insert(envVar).values({ id: "evr_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, appId: s.app.id, kind: "production", key: "E2E_ENDPOINT", value: endpoint, secret: false, actorType: "user", actorUserId: owner.userId });

    const dep = await t.call(routes.deploymentsCreate, { as: owner, params: { project: "shop", app: "web" }, body: { uploadId: await upload(await archive()) } as never });
    expect(dep.statusCode, dep.body).toBe(202);
    const id = dep.json().id as string;
    const done = await until(async () => {
      const r = (await t.call(routes.deploymentsGet, { as: owner, params: { deployment: id as never } })).json();
      return ["live", "failed", "cancelled", "superseded"].includes(r.status) && r;
    }, "the deployment to end", 300_000);
    expect(done.status, JSON.stringify(done.failure)).toBe("live");
    await until(async () => (await hit(appHost, "/").catch(() => null))?.body === "written by the app" && true, "the app to write an object and read it back", 60_000);

    // What the app was given, as the app reports it (it leaves the secrets and key ids out).
    const uploads = await getBucket("uploads");
    const media = await getBucket("media");
    const env = JSON.parse((await hit(appHost, "/env")).body) as Record<string, string>;
    expect(env).toEqual({
      S3_ENDPOINT: `http://${s3Host}`, S3_REGION: "garage", S3_BUCKET: uploads.access.bucket, S3_FORCE_PATH_STYLE: "true",
      MEDIA_ENDPOINT: `http://${s3Host}`, MEDIA_REGION: "garage", MEDIA_BUCKET: media.access.bucket, MEDIA_FORCE_PATH_STYLE: "true", MEDIA_PUBLIC_URL: `http://${s3Host}/public/${media.access.bucket}`,
      AWS_REGION: "garage", AWS_ENDPOINT_URL_S3: `http://${s3Host}`,
    });
    expect(uploads.credentials!.map((c) => c.app)).toEqual(["web"]);

    // CORS: the app's own address is allowed to call the bucket from a browser, another origin is not.
    const preflight = (origin: string) => hit(s3Host, `/${uploads.access.bucket}/hello.txt`, { method: "OPTIONS", headers: { origin, "access-control-request-method": "PUT", "access-control-request-headers": "content-type" } });
    const ok = await preflight(`http://${appHost}`);
    expect(ok.status, ok.body).toBe(200);
    expect(ok.headers["access-control-allow-origin"]).toBe(`http://${appHost}`);
    expect((await preflight("http://evil.example.com")).status).toBe(403);
  }, 480_000);

  it("makes a presigned URL that works from outside through Caddy, and not when it is altered", async () => {
    const url = new URL((await hit(appHost, "/presign")).body);
    const viaCaddy = (u: URL) => hit(u.host, `${u.pathname}${u.search}`);
    const good = await viaCaddy(url);
    expect(good.status, good.body).toBe(200);
    expect(good.body).toBe("written by the app");
    if (!lanIp) return; // the app signed for Garage's own name: the proof through the public name needs this machine's address
    expect(url.host).toBe(`${s3Host}:${httpPort}`); // signed for the public name, so a browser can use it
    const altered = new URL(url);
    altered.searchParams.set("X-Amz-Signature", "0".repeat(64));
    expect((await viaCaddy(altered)).status).toBe(403);
    expect((await hit(url.host, url.pathname)).status).toBe(403); // no signature at all
  }, 60_000);
});

describe("public and private", () => {
  it("serves a public bucket's objects to anyone at /public/<bucket>/<key>, and a private one's to no one", async () => {
    const uploads = await getBucket("uploads");
    const media = await getBucket("media");
    expect(media.public).toBe(true);
    expect(media.access.publicUrl).toBe(`http://${s3Host}/public/${media.access.bucket}`);
    expect(uploads.access.publicUrl).toBeNull();

    const pub = await publicRead(media.access.bucket, "/public/{b}/logo.txt");
    expect(pub).toMatchObject({ status: 200, body: "a public file" });
    expect(pub.headers["content-type"]).toMatch(/text\/plain/);
    expect((await publicRead(media.access.bucket, "/{b}/logo.txt")).status).toBe(403); // the S3 path is never anonymous
    expect((await publicRead(uploads.access.bucket, "/public/{b}/hello.txt")).status).toBe(404); // private: not served
    expect((await publicRead(uploads.access.bucket, "/{b}/hello.txt")).status).toBe(403);
    expect((await publicRead("nd-nosuchbucket", "/public/{b}/x")).status).toBe(404);
  }, 60_000);

  it("closes a public bucket again, and opens a private one, at once", async () => {
    const media = await getBucket("media");
    const uploads = await getBucket("uploads");
    const set = (ref: string, isPublic: boolean) => t.call(routes.bucketsUpdate, { as: owner, params: { ...params, bucket: ref }, body: { public: isPublic } });
    expect((await set("media", false)).statusCode).toBe(200);
    expect((await publicRead(media.access.bucket, "/public/{b}/logo.txt")).status).toBe(404);
    expect((await set("uploads", true)).statusCode).toBe(200);
    expect(await publicRead(uploads.access.bucket, "/public/{b}/hello.txt")).toMatchObject({ status: 200, body: "written by the app" });
    expect((await set("uploads", false)).statusCode).toBe(200);
    expect((await publicRead(uploads.access.bucket, "/public/{b}/hello.txt")).status).toBe(404);
    expect((await set("media", true)).statusCode).toBe(200);
    expect((await publicRead(media.access.bucket, "/public/{b}/logo.txt")).status).toBe(200);
  }, 60_000);

  it("stops writes at the size limit", async () => {
    const media = await getBucket("media"); // 50 MiB
    const key = media.credentials![0]!;
    expect(media.maxSizeMb).toBe(50);
    expect((await t.call(routes.bucketsUpdate, { as: owner, params: { ...params, bucket: "media" }, body: { maxSizeMb: 1 } })).statusCode).toBe(200);
    expect((await s3(key, "PUT", `/${media.access.bucket}/big.bin`, "x".repeat(2 * 1024 * 1024))).status).toBeGreaterThanOrEqual(400);
    expect((await s3(key, "PUT", `/${media.access.bucket}/small.txt`, "fits")).status).toBe(200);
  }, 60_000);
});

describe("deleting", () => {
  it("names what is lost, refuses while attached, then empties and removes the bucket, its keys and its objects, and leaves Garage running", async () => {
    const media = await getBucket("media");
    const key = media.credentials![0]!;
    expect((await s3(key, "GET", `/${media.access.bucket}/logo.txt`)).status).toBe(200);

    const refused = await t.call(routes.bucketsDelete, { as: owner, params: { ...params, bucket: "media" } });
    expect(refused.statusCode).toBe(409);
    const dry = await t.call(routes.bucketsDelete, { as: owner, params: { ...params, bucket: "media" }, query: { dryRun: true, force: true } });
    expect(dry.json().summary).toMatch(/\d+ object\(s\)/);
    expect(dry.json().wouldDo.map((w: { action: string }) => w.action)).toEqual(["delete access key", "delete objects", "delete bucket"]);
    expect((await getBucket("media")).access.usage!.objects).toBeGreaterThanOrEqual(2);

    const res = await t.call(routes.bucketsDelete, { as: owner, params: { ...params, bucket: "media" }, query: { force: true } });
    expect(res.statusCode, res.body).toBe(200);
    expect((await t.db.select().from(bucketTable)).map((b) => b.name)).toEqual(["uploads"]);
    // Gone from Garage: the bucket does not exist and the app's key for it signs nothing any more.
    const a = await garageUrls();
    const info = await fetch(`${a.adminUrl}/v2/GetBucketInfo?globalAlias=${media.access.bucket}`, { headers: { authorization: `Bearer ${adminTokenOf(t.deps.key)}` } });
    expect(info.status).toBe(404);
    expect((await s3(key, "GET", `/${media.access.bucket}/logo.txt`)).status).toBeGreaterThanOrEqual(400);
    expect((await publicRead(media.access.bucket, "/public/{b}/logo.txt")).status).toBe(404);

    const last = await t.call(routes.bucketsDelete, { as: owner, params: { ...params, bucket: "uploads" }, query: { force: true } });
    expect(last.statusCode, last.body).toBe(200);
    expect(await t.db.select().from(bucketTable)).toHaveLength(0);
    expect((await garageState(suffix))?.running).toBe(true); // kept running with no buckets: simpler than a second start path
  }, 120_000);
});
