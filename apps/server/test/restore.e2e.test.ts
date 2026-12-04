import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import * as tar from "tar";
import { backupSchema } from "@onenomad/schema/entities/backup";
import { serviceDetailSchema } from "@onenomad/schema/entities/service";
import { routes } from "@onenomad/schema/routes/registry";
import registerBackupJob from "../src/backups/backup.job.ts";
import { ENVELOPE_NAME, encryptKey, readKeyInput } from "../src/backups/keyfile.ts";
import { isRestoring } from "../src/backups/maintenance.ts";
import { restoreServer, RestoreRefused, type RestoreEnv } from "../src/backups/restore.ts";
import { BACKUP_GROUP } from "../src/backups/run.ts";
import { keyOf, s3GetBuffer, s3List, type S3Target } from "../src/backups/s3.ts";
import { ensureGarage } from "../src/buckets/garage.ts";
import { GARAGE_REGION, type GarageOps } from "../src/buckets/garage-ops.ts";
import { s3Fetch, type S3Credentials } from "../src/buckets/sigv4.ts";
import { encrypt } from "../src/crypto.ts";
import { closeDb, createDb } from "../src/db/client.ts";
import { backup, backupSetting, bucket, deployment, job, service } from "../src/db/schema.ts";
import { BUILD_JOB_TYPE } from "../src/build/build.job.ts";
import { defaultReach } from "../src/deploy/deploy.job.ts";
import { docker } from "../src/docker/client.ts";
import { garageAddress, removeGarageObjects } from "../src/docker/garage.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { LABEL_MANAGED, testRunLabels } from "../src/docker/labels.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { removeServiceObjects, serviceNetworkName } from "../src/docker/services.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import registerProvisionJob from "../src/services/provision.job.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment, seedUploadRow, type Deployable } from "./deploy-seed.ts";
import { TEMPLATE_DB } from "./pg-template.ts";

// Restoring a whole server against real Docker (task 6.6, F19). One install is built up (a project, an app live from an uploaded folder, a Postgres service with rows,
// a bucket with an object), backed up (platform, database, buckets, sources, to local disk and to a real S3), and the old server's containers and volumes are removed.
// Then a NEW platform database (a fresh migrated one), data folder and key file are restored from the backups: first from the local folder, then from the off-server copy
// with the locked key. Both installs share one Docker daemon and one Postgres (two full stacks would take much longer); the two-install end-to-end is task 6.8.
// What this does not do: build the app. The restore queues its build for the restarted server's worker, and the builder needs the network: 6.8 runs it.
// Needs Docker; the first run pulls Postgres and Garage. Run with --no-file-parallelism.
const PG = "postgres:17.6-alpine";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const suffix = `rs${sfx}`; // the storage of the old and the restored server (same name: it is the same server, rebuilt)
const offSuffix = `ro${sfx}`; // the off-server S3, a second Garage
const net = `nd-test-apps-${sfx}`;
const PASSPHRASE = "a long passphrase for this test";
const stopWorker = new AbortController();
const dirs: string[] = [];
const databases: string[] = [];
let worker: Promise<void> | undefined;
let owner: Credentials;
let s: Deployable;
let svcId = "";
let connection = "";
let uploadId = "";
let creds: S3Credentials;
let dataOps: GarageOps;
let offTarget: S3Target;
let adminUrl = "";
let bucketPath = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = async (what: string) => { const d = await mkdtemp(join(tmpdir(), `nd-rs-${what}-`)); dirs.push(d); return d; };

async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(400);
  }
}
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
const psql = async (sql: string) => {
  const r = await inNetwork(serviceNetworkName(svcId), `psql "${connection}" -v ON_ERROR_STOP=1 -Atc "${sql}"`);
  expect(r.code, r.out).toBe(0);
  return r.out;
};
const pets = () => psql("select coalesce(string_agg(name, ',' order by name), '') from pets");

async function runBackup(target: string) {
  const res = await t.call(routes.backupsRun, { as: owner, body: { target } });
  expect(res.statusCode, res.body).toBe(202);
  const id = res.json<{ items: { id: string }[] }>().items[0]!.id;
  return until(async () => {
    const b = backupSchema.parse((await t.call(routes.backupsGet, { as: owner, params: { backup: id } })).json());
    return b.status !== "running" && (b.status === "failed" || b.remote.status !== "none") && b; // the copy off the server is made after the row says succeeded
  }, `backup ${id}`, 240_000);
}
/** A fresh migrated platform database: a new server's, before setup. */
async function freshDatabase(): Promise<string> {
  const name = `nd_rs_${randomBytes(5).toString("hex")}`;
  const admin = createDb(adminUrl);
  await admin.$client.query(`create database ${name} template ${TEMPLATE_DB}`);
  await closeDb(admin);
  databases.push(name);
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  return u.toString();
}
/** The old server is gone: its service container, volume and network, and its storage container and volumes. */
async function destroyOldServer() {
  await removeServiceObjects(svcId);
  await removeGarageObjects(suffix);
}
const objectAt = async (path: string) => {
  const url = (await garageAddress(suffix, net, defaultReach()))!.s3Url;
  return s3Fetch(url, creds, { method: "GET", path });
};

beforeAll(async () => {
  adminUrl = inject("pgAdminUrl");
  await ensureImagePulled(PG);
  await ensureNetwork(net);
  resetHandlers();
  t.deps.config.databaseUrl = t.url;
  t.deps.config.garageSuffix = suffix;
  t.deps.config.appsNetwork = net;
  registerProvisionJob(t.deps);
  registerBackupJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `rs-${sfx}`, pollIntervalMs: 200, concurrency: 3, groupLimits: { [BACKUP_GROUP]: 1 }, signal: stopWorker.signal });
  owner = await t.signedInOwner();
  s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });

  // the app: live from an uploaded folder, whose archive is on disk
  const up = await seedUploadRow(t.db, s);
  uploadId = up.id;
  await mkdir(join(t.deps.config.dataDir, "uploads"), { recursive: true });
  const src = await tmp("src");
  await writeFile(join(src, "server.js"), "require('http').createServer((q, r) => r.end('hello from the restored app')).listen(3000)");
  await tar.create({ gzip: true, cwd: src, file: join(t.deps.config.dataDir, "uploads", `${up.id}.tar.gz`) }, ["server.js"]);
  await seedDeployment(t.db, s, owner.userId, { status: "live", sourceUploadId: up.id, ref: up.id });

  // the Postgres service with rows
  const res = await t.call(routes.servicesCreate, { as: owner, params: { project: "shop" }, body: { kind: "postgres", name: "Main", version: "17" } });
  expect(res.statusCode, res.body).toBe(202);
  const d = await until(async () => {
    const got = serviceDetailSchema.parse((await t.call(routes.servicesGet, { as: owner, params: { project: "shop", service: "main" } })).json());
    if (got.status === "failed") throw new Error(`the service failed: ${got.statusReason}`);
    return got.status === "running" && got;
  }, "the service to run", 180_000);
  svcId = d.id;
  connection = d.connection!.url;
  await psql("create table pets(name text); insert into pets values ('rex'), ('tom'), ('fido')");

  // the storage with a bucket and an object (what 6.5's bucket job leaves)
  dataOps = await ensureGarage(t.deps);
  const alias = `nd-${randomBytes(4).toString("hex")}`;
  const garageId = await dataOps.createBucket(alias);
  const k = await dataOps.createKey("test");
  await dataOps.allowKey(garageId, k.accessKeyId);
  creds = { accessKeyId: k.accessKeyId, secret: k.secret, region: GARAGE_REGION };
  await t.db.insert(bucket).values({ id: "bkt_restore_test", organisationId: owner.organisationId, projectId: s.project.id, name: "uploads", alias, garageId, status: "running", actorType: "user", actorUserId: owner.userId });
  const put = await s3Fetch((await garageAddress(suffix, net, defaultReach()))!.s3Url, creds, { method: "PUT", path: `/${alias}/photos/cat.txt`, body: Buffer.from("a cat, as an object") });
  expect(put.status).toBe(200);
  bucketPath = `/${alias}/photos/cat.txt`;

  // the off-server S3: a second Garage, with the key kept under a passphrase (what `camp-admin key offsite enable` stores)
  const off = await ensureGarage({ key: randomBytes(32), config: { appsNetwork: net, garageSuffix: offSuffix } });
  const offId = await off.createBucket("nd-backups");
  const offKey = await off.createKey("backups");
  await off.allowKey(offId, offKey.accessKeyId);
  const offUrl = (await garageAddress(offSuffix, net, defaultReach()))!.s3Url;
  offTarget = { endpoint: offUrl, region: GARAGE_REGION, bucket: "nd-backups", accessKeyId: offKey.accessKeyId, secretAccessKey: offKey.secret, prefix: "server-one" };
  await t.db.insert(backupSetting).values({
    organisationId: owner.organisationId, s3Endpoint: offUrl, s3Region: GARAGE_REGION, s3Bucket: "nd-backups", s3AccessKeyId: offKey.accessKeyId,
    s3Secret: encrypt(offKey.secret, t.deps.key), s3Prefix: "server-one", keyEnvelope: encryptKey(t.deps.key, PASSPHRASE),
  });
}, 600_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  if (svcId) await removeServiceObjects(svcId).catch(() => undefined);
  await removeGarageObjects(suffix).catch(() => undefined);
  await removeGarageObjects(offSuffix).catch(() => undefined);
  await removeNetwork(net).catch(() => undefined);
  const admin = createDb(adminUrl);
  for (const name of databases) await admin.$client.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
  await closeDb(admin);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 180_000);

describe("backing up everything a restore needs", () => {
  it("takes the platform database, the Postgres service, the storage and the sources, copies them off the server, and puts the key in none of them", async () => {
    const platform = await runBackup("platform");
    const database = await runBackup("shop/main");
    const buckets = await runBackup("buckets");
    const sources = await runBackup("sources");
    for (const b of [platform, database, buckets, sources]) expect(b, JSON.stringify(b)).toMatchObject({ status: "succeeded", remote: { status: "uploaded", error: null } });
    expect(buckets).toMatchObject({ kind: "buckets", location: "backups/buckets" });
    expect(sources).toMatchObject({ kind: "sources", location: "backups/sources" });

    // off-server: every part is there, and so is the locked key
    const keys = await s3List(offTarget, "server-one/");
    for (const part of [`platform/${platform.id}.dump`, `service/${database.id}.dump`, "buckets/.mirror.json", "buckets/meta/db.lmdb/data.mdb", "sources/sources.json", `sources/${uploadId}.tar.gz`, ENVELOPE_NAME]) {
      expect(keys, part).toContain(`server-one/${part}`);
    }
    const copy = (await s3GetBuffer(offTarget, keyOf(offTarget, ENVELOPE_NAME)))!;
    expect(readKeyInput(copy, PASSPHRASE).equals(t.deps.key)).toBe(true);
    expect(copy.includes(t.deps.key)).toBe(false);

    // the key itself is in no backup file, local or remote: not raw, not as base64
    const base64 = Buffer.from(t.deps.key.toString("base64"));
    const root = join(t.deps.config.dataDir, "backups");
    for (const f of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!f.isFile() || f.name.endsWith("data.mdb")) continue; // the metadata store is binary and large; node_key is Garage's own, not ours
      const bytes = await readFile(join(f.parentPath, f.name));
      expect(bytes.includes(t.deps.key), f.name).toBe(false);
      expect(bytes.includes(base64), f.name).toBe(false);
    }
    expect(JSON.parse(await readFile(join(root, "sources", "sources.json"), "utf8"))).toMatchObject({ items: [{ appSlug: "web", uploadId }], skipped: [] });
  }, 900_000);
});

describe("restoring a new server", () => {
  const envOf = (db: ReturnType<typeof createDb>, url: string, dataDir: string, keyFile: string): RestoreEnv => ({
    db, databaseUrl: url, dataDir, keyFile, appsNetwork: net, garageSuffix: suffix, publicBaseUrl: "http://nomad.test", serverIp: null, appsDomain: null,
  });
  const log = () => undefined;

  it("from the backup folder: the database, the key, the Postgres data, the object and the queued app are back; a wrong key or a used server is refused first", async () => {
    await destroyOldServer();
    const url = await freshDatabase();
    const db = createDb(url);
    const dataDir = await tmp("new");
    const keyFile = join(dataDir, "secret.key");
    const newServersKey = randomBytes(32);
    await writeFile(keyFile, newServersKey);
    const env = envOf(db, url, dataDir, keyFile);
    const from = { dir: join(t.deps.config.dataDir, "backups") };

    // a wrong key changes nothing, and the server is not told to stop serving
    await expect(restoreServer(env, { source: from, key: randomBytes(32), force: false }, log)).rejects.toThrow(/not the one the backup was made with/);
    expect(isRestoring(dataDir)).toBe(false);
    expect((await readFile(keyFile)).equals(newServersKey)).toBe(true);

    const report = await restoreServer(env, { source: from, key: t.deps.key, force: false }, log);
    expect(report.platform?.backupId).toMatch(/^bak_/);
    expect(report.services).toEqual([{ project: "shop", service: "main", kind: "postgres", status: "running", data: "restored" }]);
    expect(report.buckets).toBe("restored");
    expect(report.sourcesRestored).toBe(1);
    expect(report.apps).toEqual([{ app: "shop/web", how: "queued from uploaded source" }]);

    // the key file is the old server's; the new server's own is kept aside
    expect((await readFile(keyFile)).equals(t.deps.key)).toBe(true);
    expect((await readdir(dataDir)).some((f) => f.startsWith("secret.key.before-restore-"))).toBe(true);
    // the server is held back until it is started again, by the flag the restore leaves
    expect(isRestoring(dataDir)).toBe(true);

    // the Postgres data
    expect(await pets()).toBe("fido,rex,tom");
    // the object, by the same key and name, from a Garage made again from the mirror
    const got = await objectAt(bucketPath);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("a cat, as an object");
    // the app: its source is on disk and a build is queued for the restarted server's worker; the live row that no container backs is ended
    expect(existsSync(join(dataDir, "uploads", `${uploadId}.tar.gz`))).toBe(true);
    const deployments = await db.select().from(deployment).where(eq(deployment.appId, s.app.id));
    expect(deployments.map((d) => d.status).sort()).toEqual(["queued", "superseded"]);
    expect(deployments.find((d) => d.status === "queued")).toMatchObject({ sourceUploadId: uploadId });
    const jobs = await db.select().from(job).where(eq(job.type, BUILD_JOB_TYPE));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "queued" });
    // the service row is the old one, running again
    expect((await db.select().from(service).where(eq(service.id, svcId)))[0]).toMatchObject({ status: "running" });
    // the old server's job rows are not run by the new one, and rows for backups that are not on this server are gone
    expect(report.needsPerson.join("\n")).not.toMatch(/web/);
    for (const b of await db.select().from(backup)) if (b.localPath && (b.kind === "platform" || b.kind === "service")) expect(existsSync(join(dataDir, b.localPath))).toBe(true);

    // no backup is `running` on the new server (the dump held its own backup's row so): `backups run` would hand such a row back and start nothing
    expect((await db.select().from(backup)).filter((b) => b.status === "running")).toEqual([]);
    expect((await db.select().from(backup).where(eq(backup.id, report.platform!.backupId)))[0]).toMatchObject({ status: "succeeded" });

    // it is no longer a new server
    await expect(restoreServer(env, { source: from, key: t.deps.key, force: false }, log)).rejects.toBeInstanceOf(RestoreRefused);
    await closeDb(db);
  }, 900_000);

  it("from the off-server copy with the locked key copy: the same server comes back, on another database and data folder", async () => {
    await destroyOldServer();
    const url = await freshDatabase();
    const db = createDb(url);
    const dataDir = await tmp("fromS3");
    const keyFile = join(dataDir, "secret.key");
    await writeFile(keyFile, randomBytes(32));
    // the key, from the copy the owner locked (no key file given)
    const key = readKeyInput((await s3GetBuffer(offTarget, keyOf(offTarget, ENVELOPE_NAME)))!, PASSPHRASE);
    expect(key.equals(t.deps.key)).toBe(true);

    const report = await restoreServer(envOf(db, url, dataDir, keyFile), { source: { s3: offTarget }, key, force: false }, log);
    expect(report.services).toEqual([{ project: "shop", service: "main", kind: "postgres", status: "running", data: "restored" }]);
    expect(report.buckets).toBe("restored");
    expect(report.apps).toEqual([{ app: "shop/web", how: "queued from uploaded source" }]);
    expect(await pets()).toBe("fido,rex,tom");
    expect(await (await objectAt(bucketPath)).text()).toBe("a cat, as an object");
    expect(existsSync(join(dataDir, "uploads", `${uploadId}.tar.gz`))).toBe(true);
    expect((await db.select().from(deployment).where(and(eq(deployment.appId, s.app.id), eq(deployment.status, "queued")))).length).toBe(1);
    await closeDb(db);
  }, 900_000);
});
