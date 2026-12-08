import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as tar from "tar";
import { backupSchema } from "@onenomad/schema/entities/backup";
import { serviceDetailSchema } from "@onenomad/schema/entities/service";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import registerBackupJob from "../src/backups/backup.job.ts";
import { BACKUP_GROUP } from "../src/backups/run.ts";
import { s3Request, type S3Target } from "../src/backups/s3.ts";
import { appEvent, backup, service } from "../src/db/schema.ts";
import { docker } from "../src/docker/client.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { LABEL_MANAGED, testRunLabels } from "../src/docker/labels.ts";
import { removeServiceObjects, serviceNetworkName } from "../src/docker/services.ts";
import { resetHandlers, runWorker } from "../src/jobs/queue.ts";
import registerProvisionJob from "../src/services/provision.job.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";

// Backups against real Docker (task 6.4): a Postgres service is dumped, its data changed, restored, and the old data is back; a failed restore changes nothing; the
// platform's own database is dumped into a file pg_restore can list; the off-server copy goes to a real S3 (Garage) and a wrong endpoint fails with a `backup.failed`
// event while the local file stays. Needs Docker; the first run pulls Postgres and Garage. Run with --no-file-parallelism.
const PG = "postgres:17.6-alpine"; // the platform's own image, and the one this test's service uses (major 17)
const GARAGE = "dxflrs/garage:v2.6.0";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const garageName = `nd-test-garage-${sfx}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stopWorker = new AbortController();
const dirs: string[] = [];
let worker: Promise<void> | undefined;
let owner: Credentials;
let svcId = "";
let connection = "";

async function until<T>(fn: () => Promise<T | undefined | false>, what: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(400);
  }
}

/** Runs a shell command in a throwaway container of the Postgres image on `network`. */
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

/** What `pg_restore --list` says about a dump file: proof it is a dump pg_restore reads, and a way to look inside. */
function listDump(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn("docker", ["run", "--rm", "-i", PG, "pg_restore", "--list"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (c: Buffer) => { out += c.toString(); });
    p.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`pg_restore --list exited ${code}: ${err}`))));
    createReadStream(file).on("error", reject).pipe(p.stdin);
  });
}

async function wait(id: string) {
  return until(async () => {
    const b = backupSchema.parse((await t.call(routes.backupsGet, { as: owner, params: { backup: id } })).json());
    return b.status !== "running" && b;
  }, `backup ${id}`, 180_000);
}
async function runBackup(target: string) {
  const res = await t.call(routes.backupsRun, { as: owner, body: { target } });
  expect(res.statusCode, res.body).toBe(202);
  return wait(res.json<{ items: { id: string }[] }>().items[0]!.id);
}
/** With an off-server target: the copy is made after the row says succeeded, so its outcome is waited for too. */
async function runBackupAndCopy(target: string) {
  const { id } = await runBackup(target);
  return until(async () => {
    const b = backupSchema.parse((await t.call(routes.backupsGet, { as: owner, params: { backup: id } })).json());
    return (b.status === "failed" || b.remote.status !== "none") && b;
  }, `the off-server copy of backup ${id}`, 180_000);
}
const fileOf = (b: { location: string | null }) => join(t.deps.config.dataDir, b.location!);

beforeAll(async () => {
  await Promise.all([ensureImagePulled(PG), ensureImagePulled(GARAGE)]);
  resetHandlers();
  t.deps.config.databaseUrl = t.url;
  registerProvisionJob(t.deps);
  registerBackupJob(t.deps);
  worker = runWorker({ db: t.db as never, workerId: `bk-${sfx}`, pollIntervalMs: 200, concurrency: 3, groupLimits: { [BACKUP_GROUP]: 1 }, signal: stopWorker.signal });
  owner = await t.signedInOwner();
  await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const res = await t.call(routes.servicesCreate, { as: owner, params: { project: "shop" }, body: { kind: "postgres", name: "Main", version: "17" } });
  expect(res.statusCode, res.body).toBe(202);
  const d = await until(async () => {
    const got = serviceDetailSchema.parse((await t.call(routes.servicesGet, { as: owner, params: { project: "shop", service: "main" } })).json());
    if (got.status === "failed") throw new Error(`the service failed: ${got.statusReason}`);
    return got.status === "running" && got;
  }, "the service to run", 180_000);
  svcId = d.id;
  connection = d.connection!.url;
}, 300_000);

afterAll(async () => {
  stopWorker.abort();
  await worker?.catch(() => undefined);
  if (svcId) await removeServiceObjects(svcId).catch(() => undefined);
  await docker().getContainer(garageName).remove({ force: true, v: true }).catch(() => undefined);
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await rm(t.deps.config.dataDir, { recursive: true, force: true });
}, 120_000);

describe("a Postgres service", () => {
  it("is backed up to a dump pg_restore reads, and restored: the data changed since is replaced by what was backed up", async () => {
    await psql("create table pets(name text); insert into pets values ('rex'), ('tom'), ('fido')");
    const b = await runBackup("main");
    expect(b, JSON.stringify(b)).toMatchObject({ kind: "service", target: "main", serviceId: svcId, sourceVersion: "17", status: "succeeded", trigger: "manual", remote: { status: "none" }, error: null });
    expect(b.sizeBytes).toBeGreaterThan(100);
    expect(b.location).toBe(`backups/service/${b.id}.dump`);
    expect((await stat(fileOf(b))).size).toBe(b.sizeBytes);
    if (process.platform !== "win32") expect((await stat(fileOf(b))).mode & 0o777).toBe(0o600);
    expect(await listDump(fileOf(b))).toContain("TABLE DATA public pets");
    expect(JSON.parse(await readFile(fileOf(b).replace(/\.dump$/, ".json"), "utf8"))).toMatchObject({ id: b.id, kind: "service", serviceSlug: "main", serviceId: svcId, sourceVersion: "17", database: "app", user: "app", sizeBytes: b.sizeBytes });

    await psql("delete from pets; insert into pets values ('new'); create table later(x int)");
    expect(await pets()).toBe("new");

    const params = { project: "shop", service: "main" };
    const plan = await t.call(routes.servicesRestore, { as: owner, params, body: { backup: b.id as never }, query: { dryRun: true } });
    expect(plan.statusCode, plan.body).toBe(200);
    expect(plan.json().dryRun).toBe(true);
    expect(await pets()).toBe("new"); // a dry run changes nothing

    const res = await t.call(routes.servicesRestore, { as: owner, params, body: { backup: b.id as never } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: svcId, backup: b.id, restored: true });
    expect(await pets()).toBe("fido,rex,tom");
    expect(await psql("select count(*) from later")).toBe("0"); // what the dump does not have stays, as the answer says
  }, 300_000);

  it("changes nothing when the restore fails: a file that is not a dump leaves the data as it was", async () => {
    await psql("delete from pets; insert into pets values ('keep')");
    const id = newId(idPrefixes.backup);
    const rel = `backups/service/${id}.dump`;
    await writeFile(join(t.deps.config.dataDir, rel), "this is not a dump");
    await t.db.insert(backup).values({ id, organisationId: owner.organisationId, kind: "service", target: "main", serviceId: svcId, sourceVersion: "17", trigger: "manual", status: "succeeded", startedAt: new Date(), finishedAt: new Date(), sizeBytes: 18, localPath: rel });
    const res = await t.call(routes.servicesRestore, { as: owner, params: { project: "shop", service: "main" }, body: { backup: id as never } });
    expect(res.statusCode, res.body).toBe(500);
    expect(res.json().message).toMatch(/changed nothing/);
    expect(await pets()).toBe("keep");
  }, 120_000);

  it("records a dump that fails (the service is down) as an event for notifications", async () => {
    // the service goes away under the backup: the dump cannot reach it
    const [row] = await t.db.select().from(service).where(eq(service.id, svcId));
    await docker().getContainer(`nd-svc-${row!.id}`).stop({ t: 1 });
    const b = await runBackup("main");
    expect(b).toMatchObject({ status: "failed", location: null });
    expect(b.error).toMatch(/pg_dump failed|Could not|could not/i);
    const events = await t.db.select().from(appEvent).where(and(eq(appEvent.type, "backup.failed"), eq(appEvent.subjectId, b.id)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organisationId: owner.organisationId, handledAt: null, detail: { stage: "dump", target: "main" } });
    await docker().getContainer(`nd-svc-${row!.id}`).start();
    await until(async () => (await docker().getContainer(`nd-svc-${row!.id}`).inspect()).State.Health?.Status === "healthy", "the service to come back", 60_000);
  }, 300_000);
});

describe("the platform's own database", () => {
  it("is dumped to a file pg_restore --list reads, with the platform's tables in it and no key file", async () => {
    const b = await runBackup("platform");
    expect(b, JSON.stringify(b)).toMatchObject({ kind: "platform", target: "platform", serviceId: null, sourceVersion: "17", status: "succeeded" });
    expect(b.location).toBe(`backups/platform/${b.id}.dump`);
    const list = await listDump(fileOf(b));
    for (const table of ["audit_event", "service", "backup", "backup_setting"]) expect(list, table).toContain(`TABLE public ${table}`);
    expect(JSON.parse(await readFile(fileOf(b).replace(/\.dump$/, ".json"), "utf8"))).toMatchObject({ kind: "platform", sourceVersion: "17" });
    expect(await readFile(fileOf(b)).then((x) => x.includes(Buffer.from("-----BEGIN")))).toBe(false); // the dump holds the database, not the install key file
  }, 300_000);

  it("fails with a reason and an event when the server does not know where its database is", async () => {
    const url = t.deps.config.databaseUrl;
    delete t.deps.config.databaseUrl;
    try {
      const b = await runBackup("platform");
      expect(b).toMatchObject({ status: "failed" });
      expect(b.error).toContain("does not know its own database");
      const [ev] = await t.db.select().from(appEvent).where(and(eq(appEvent.type, "backup.failed"), eq(appEvent.subjectId, b.id)));
      expect(ev).toMatchObject({ projectId: null, detail: { stage: "dump", target: "platform" } });
    } finally {
      t.deps.config.databaseUrl = url as string;
    }
  }, 120_000);
});

describe("the off-server copy, to a real S3 (Garage)", () => {
  let target: S3Target;
  const exec = async (cmd: string[]) => {
    const e = await docker().getContainer(garageName).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await e.start({ Detach: false, Tty: false });
    const out = new PassThrough();
    let text = "";
    out.on("data", (c: Buffer) => { text += c.toString(); });
    docker().modem.demuxStream(stream, out, out);
    await new Promise((r) => { stream.once("end", r); stream.once("close", r); });
    return { code: (await e.inspect()).ExitCode ?? -1, out: text };
  };
  const settings = (offServer: Record<string, unknown> | null) => t.call(routes.backupsSettingsUpdate, { as: owner, body: { offServer } as never });

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-garage-"));
    dirs.push(dir);
    await writeFile(join(dir, "garage.toml"), [
      'metadata_dir = "/var/lib/garage/meta"', 'data_dir = "/var/lib/garage/data"', 'db_engine = "lmdb"', "replication_factor = 1",
      'rpc_bind_addr = "127.0.0.1:3901"', `rpc_secret = "${randomBytes(32).toString("hex")}"`, "", "[s3_api]", 's3_region = "garage"', 'api_bind_addr = "0.0.0.0:3900"', "",
    ].join("\n"));
    const c = await docker().createContainer({
      name: garageName, Image: GARAGE, Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() }, ExposedPorts: { "3900/tcp": {} },
      HostConfig: { Memory: 256 * 1024 * 1024, PortBindings: { "3900/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] } },
    });
    await c.putArchive(Readable.from(tar.create({ cwd: dir, portable: true }, ["garage.toml"])) as NodeJS.ReadableStream, { path: "/etc" });
    await c.start();
    const nodeId = await until(async () => /^([0-9a-f]{16})/m.exec((await exec(["/garage", "status"]).catch(() => ({ out: "" }))).out)?.[1], "garage to answer", 60_000);
    expect((await exec(["/garage", "layout", "assign", "-z", "dc1", "-c", "1G", nodeId])).code).toBe(0);
    expect((await exec(["/garage", "layout", "apply", "--version", "1"])).code).toBe(0);
    const key = await exec(["/garage", "key", "create", "backup-key"]);
    const accessKeyId = /Key ID:\s*(\S+)/.exec(key.out)?.[1];
    const secretAccessKey = /Secret key:\s*(\S+)/.exec(key.out)?.[1];
    expect(accessKeyId && secretAccessKey, "garage key create said no key").toBeTruthy();
    expect((await exec(["/garage", "bucket", "create", "nd-backups"])).code).toBe(0);
    expect((await exec(["/garage", "bucket", "allow", "--read", "--write", "--owner", "nd-backups", "--key", "backup-key"])).code).toBe(0);
    const port = (await c.inspect()).NetworkSettings.Ports["3900/tcp"]![0]!.HostPort;
    target = { endpoint: `http://127.0.0.1:${port}`, region: "garage", bucket: "nd-backups", accessKeyId: accessKeyId!, secretAccessKey: secretAccessKey!, prefix: "server-one" };
  }, 240_000);

  it("tests the target by writing and deleting an object, then copies a backup and its manifest, which can be read back", async () => {
    const saved = await settings({ endpoint: target.endpoint, region: target.region, bucket: target.bucket, accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey, prefix: target.prefix });
    expect(saved.statusCode, saved.body).toBe(200);
    const test = await until(async () => { const r = (await t.call(routes.backupsTestTarget, { as: owner })).json<{ ok: boolean; error: string | null }>(); return r.ok ? r : (await sleep(1000), false); }, "the bucket to accept a write", 60_000);
    expect(test).toEqual({ ok: true, error: null });

    const b = await runBackupAndCopy("platform");
    expect(b, JSON.stringify(b)).toMatchObject({ status: "succeeded", remote: { status: "uploaded", key: `server-one/platform/${b.id}.dump`, error: null } });
    for (const [key, size] of [[b.remote.key!, b.sizeBytes!], [`server-one/platform/${b.id}.json`, (await stat(fileOf(b).replace(/\.dump$/, ".json"))).size]] as const) {
      let got = 0;
      const res = await s3Request(target, "GET", key, undefined, { onBody: async (s) => { for await (const chunk of s) got += (chunk as Buffer).length; } });
      expect(res.status, key).toBe(200);
      expect(got, key).toBe(size);
    }
    expect(await t.db.select().from(appEvent).where(and(eq(appEvent.type, "backup.failed"), eq(appEvent.subjectId, b.id)))).toHaveLength(0);
  }, 300_000);

  it("a wrong endpoint marks the copy failed, writes backup.failed and keeps the local file", async () => {
    await settings({ endpoint: "http://127.0.0.1:1", region: "garage", bucket: "nd-backups", accessKeyId: target.accessKeyId, prefix: "server-one" });
    const test = (await t.call(routes.backupsTestTarget, { as: owner })).json<{ ok: boolean; error: string }>();
    expect(test.ok).toBe(false);
    expect(test.error).toBeTruthy();

    const b = await runBackupAndCopy("platform");
    expect(b.status).toBe("succeeded");
    expect(b.remote.status).toBe("failed");
    expect(b.remote.error).toBeTruthy();
    expect(b.remote.key).toBeNull();
    expect((await stat(fileOf(b))).size).toBe(b.sizeBytes); // the local copy is there
    const events = await t.db.select().from(appEvent).where(and(eq(appEvent.type, "backup.failed"), eq(appEvent.subjectId, b.id)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ handledAt: null, detail: { stage: "upload", target: "platform", localCopyKept: true } });
    expect(JSON.stringify(events[0])).not.toContain(target.secretAccessKey);
    expect(JSON.stringify(b)).not.toContain(target.secretAccessKey);
  }, 300_000);
});
