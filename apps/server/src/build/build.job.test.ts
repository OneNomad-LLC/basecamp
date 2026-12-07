import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { create } from "tar";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { eq, sql } from "drizzle-orm";
import { app, cronSecret, deployment, envVar, environment, job, sourceUpload } from "../db/schema.ts";
import { encrypt } from "../crypto.ts";
import { envVarsFor, varsOfSnapshot } from "../projects/env-vars.ts";
import { docker } from "../docker/client.ts";
import { listImages, removeImage } from "../docker/images.ts";
import { registerHandler, resetHandlers, runWorker } from "../jobs/queue.ts";
import { realOps, removeAppOutsideDatabase } from "../projects/teardown.ts";
import { readLogs } from "../logs/store.ts";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { slowIt } from "../../test/slow.ts";
import { rawTar } from "../../test/tarfix.ts";
import registerBuildJob, { BUILD_GROUP, enqueueBuild, imageTag, runBuild } from "./build.job.ts";
import { uploadPath } from "./upload.ts";

const t = withTestDb();
const KEY = randomBytes(32);
const fixtures = resolve(import.meta.dirname, "../../../../e2e/fixtures");
const dataDirs: string[] = [];
const images: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function newDataDir() {
  const dir = await mkdtemp(join(tmpdir(), `nd-buildjob-${randomBytes(3).toString("hex")}-`));
  dataDirs.push(dir);
  return dir;
}

interface Seeded { orgId: string; userId: string; appId: string; envId: string; dataDir: string }

async function seedApp(): Promise<Seeded> {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const project = await seedProject(t.db, org.id);
  const appId = newId(idPrefixes.app);
  await t.db.insert(app).values({
    id: appId, organisationId: org.id, projectId: project.id, serverId: server.id, name: "A", slug: "a",
    source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  });
  const envId = newId(idPrefixes.environment);
  await t.db.insert(environment).values({ id: envId, organisationId: org.id, appId, kind: "production" });
  return { orgId: org.id, userId: user.id, appId, envId, dataDir: await newDataDir() };
}

/** A queued deployment whose upload is `archive` (a .tar.gz buffer) or the packed contents of a folder. */
async function seedDeployment(s: Seeded, source: string | Buffer, status: "queued" | "cancelled" = "queued") {
  const uploadId = newId(idPrefixes.sourceUpload);
  await mkdir(join(s.dataDir, "uploads"), { recursive: true });
  const file = uploadPath(s.dataDir, uploadId);
  if (Buffer.isBuffer(source)) await writeFile(file, source);
  else await create({ gzip: true, file, cwd: source }, readdirSync(source));
  await t.db.insert(sourceUpload).values({
    id: uploadId, organisationId: s.orgId, appId: s.appId, storagePath: `uploads/${uploadId}.tar.gz`, sizeBytes: 1,
  });
  const id = newId(idPrefixes.deployment);
  await t.db.insert(deployment).values({
    id, organisationId: s.orgId, appId: s.appId, environmentId: s.envId, ref: uploadId, sourceUploadId: uploadId,
    status, actorType: "user", actorUserId: s.userId,
  });
  return id;
}

const fixture = (name: string) => join(fixtures, name);
const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const deployJobs = () => t.db.select().from(job).where(eq(job.type, "deploy"));
const run = (s: Seeded, id: string, signal = new AbortController().signal) =>
  runBuild({ db: t.db, dataDir: s.dataDir, encryptionKey: KEY }, { payload: { deploymentId: id } }, signal);

/** The row as the API would show it: it must satisfy the public entity. */
function expectValidEntity(r: Awaited<ReturnType<typeof row>>) {
  const parsed = deploymentSchema.safeParse({
    id: r.id, organisationId: r.organisationId, appId: r.appId, environmentId: r.environmentId, environmentKind: "production", ref: r.ref, image: r.image,
    status: r.status, url: null, rolledBackFrom: null, steps: r.steps, failure: r.failure, envHash: r.envHash, createdBy: { type: "user", userId: r.actorUserId, label: null },
    createdAt: r.createdAt.toISOString(), startedAt: r.startedAt?.toISOString() ?? null, finishedAt: r.finishedAt?.toISOString() ?? null,
  });
  expect(parsed.error?.issues).toBeUndefined();
}

beforeEach(async () => {
  await t.reset();
  resetHandlers();
});
afterAll(async () => {
  for (const i of images) await removeImage(i, { force: true }).catch(() => undefined);
  for (const d of dataDirs) await rm(d, { recursive: true, force: true });
});

describe("build job", () => {
  it("builds a Dockerfile app, records the image and hands over to exactly one deploy job", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("dockerfile-app"));
    images.push(imageTag(s.appId, id));
    await run(s, id);

    const r = await row(id);
    expect(r.status).toBe("starting");
    expect(r.image).toBe(imageTag(s.appId, id));
    const build = r.steps.find((x) => x.name === "build")!;
    expect(build.status).toBe("succeeded");
    expect(Date.parse(build.finishedAt!)).toBeGreaterThanOrEqual(Date.parse(build.startedAt!));
    expect(r.steps.filter((x) => x.name !== "build").every((x) => x.status === "pending")).toBe(true);
    expect(r.configSnapshot).toMatchObject({ port: 3000, memoryLimitMb: 512 });
    expect(r.failure).toBeNull();
    expectValidEntity(r);

    const logs = await readLogs({ dataDir: s.dataDir, deploymentId: id });
    expect(logs.length).toBeGreaterThan(3);
    expect(logs.every((l) => l.step === "build")).toBe(true);
    expect(logs.some((l) => l.stream === "system" && /Dockerfile/.test(l.text))).toBe(true);
    expect(existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(false); // the deploy job closes the log

    const jobs = await deployJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ payload: { deploymentId: id }, concurrencyGroup: null, status: "queued", organisationId: s.orgId });
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
  }, 120_000);

  it("reads vercel.json crons: keeps the valid ones on the deployment, warns about the rest in the log, and makes the cron secret", async () => {
    const s = await seedApp();
    const dir = await mkdtemp(join(tmpdir(), "nd-vercelsrc-"));
    dataDirs.push(dir);
    await writeFile(join(dir, "Dockerfile"), 'FROM busybox:1.36\nCMD ["sh", "-c", "exec sleep 1"]\n');
    await writeFile(join(dir, "vercel.json"), JSON.stringify({ crons: [{ path: "/api/ok", schedule: "0 5 * * *" }, { path: "no-slash", schedule: "0 5 * * *" }, { path: "/api/late", schedule: "70 * * * *" }] }));
    const id = await seedDeployment(s, dir);
    images.push(imageTag(s.appId, id));
    await run(s, id);

    const r = await row(id);
    expect(r.status).toBe("starting");
    expect(r.configSnapshot).toMatchObject({ vercelCrons: [{ path: "/api/ok", schedule: "0 5 * * *" }], port: 3000 });
    const text = (await readLogs({ dataDir: s.dataDir, deploymentId: id })).map((l) => l.text);
    expect(text.filter((l) => /^Warning: vercel\.json crons\[/.test(l))).toHaveLength(2);
    expect(text.some((l) => l.includes("Found 1 cron job in vercel.json"))).toBe(true);
    expect(await t.db.select().from(cronSecret).where(eq(cronSecret.appId, s.appId))).toHaveLength(1);
  }, 120_000);

  it("a build with no vercel.json keeps an empty list (so jobs from an earlier file are removed) and makes no cron secret", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("dockerfile-app"));
    images.push(imageTag(s.appId, id));
    await run(s, id);
    expect((await row(id)).configSnapshot).toMatchObject({ vercelCrons: [] });
    expect(await t.db.select().from(cronSecret).where(eq(cronSecret.appId, s.appId))).toHaveLength(0);
  }, 120_000);

  async function setVars(s: Seeded, vars: Record<string, { value: string; secret?: boolean }>) {
    for (const [key, v] of Object.entries(vars)) {
      await t.db.insert(envVar).values({
        id: newId(idPrefixes.envVar), organisationId: s.orgId, appId: s.appId, kind: "production", key,
        value: v.secret ? encrypt(v.value, KEY) : v.value, secret: v.secret ?? false, actorType: "user", actorUserId: s.userId,
      });
    }
  }
  // Unique per run: the build step that prints them would otherwise come from Docker's layer cache on a later run and print nothing.
  const run_ = randomBytes(4).toString("hex");
  const PLAIN = `plain-build-value-${run_}`;
  const SECRET = `s3cret-build-value-${run_}`;

  it("gives a Dockerfile build the variables it declares as build args, masks secrets in the log, and records the set on the deployment", async () => {
    const s = await seedApp();
    await setVars(s, { PLAIN_VAR: { value: PLAIN }, SECRET_VAR: { value: SECRET, secret: true }, UNDECLARED_VAR: { value: "not-declared-value-5" } });
    const id = await seedDeployment(s, fixture("env-app"));
    images.push(imageTag(s.appId, id));
    await run(s, id);

    const r = await row(id);
    expect(r.status).toBe("starting");
    const text = (await readLogs({ dataDir: s.dataDir, deploymentId: id })).map((l) => l.text);
    expect(text).toContain(`build sees plain: ${PLAIN}`);
    expect(text).toContain("build sees secret: ***");
    expect(text.join("\n")).not.toContain(SECRET);
    // An undeclared ARG is not sent, so Docker has nothing to warn about (and nothing to print).
    expect(text.join("\n")).not.toMatch(/not consumed|UNDECLARED_VAR|not-declared-value/);

    // The set is on the row: its hash is the one envVarsFor gives, and the stored set is encrypted (plain values are in it too).
    const now = await envVarsFor(t.db, KEY, s.appId, "production");
    expect(r.envHash).toBe(now.hash);
    expect(r.envSnapshot).toMatch(/^v1:/);
    expect(r.envSnapshot).not.toContain(PLAIN);
    expect(varsOfSnapshot(r.envSnapshot, KEY).map((v) => [v.key, v.value, v.secret])).toEqual(now.vars.map((v) => [v.key, v.value, v.secret]));
    expectValidEntity(r);
  }, 120_000);

  it("a variable changed after the build started does not change what that deployment holds; the next one sees it", async () => {
    const s = await seedApp();
    await setVars(s, { PLAIN_VAR: { value: PLAIN } });
    const first = await seedDeployment(s, fixture("env-app"));
    images.push(imageTag(s.appId, first));
    await run(s, first);
    await t.db.update(envVar).set({ value: "changed-after-build-1" }).where(eq(envVar.appId, s.appId));
    const second = await seedDeployment(s, fixture("env-app"));
    images.push(imageTag(s.appId, second));
    await run(s, second);

    expect(varsOfSnapshot((await row(first)).envSnapshot, KEY).map((v) => v.value)).toEqual([PLAIN]);
    expect(varsOfSnapshot((await row(second)).envSnapshot, KEY).map((v) => v.value)).toEqual(["changed-after-build-1"]);
    expect((await row(first)).envHash).not.toBe((await row(second)).envHash);
  }, 180_000);

  it("a deployment of an app with no variables records the hash of the empty set", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("dockerfile-app"));
    images.push(imageTag(s.appId, id));
    await run(s, id);
    expect((await row(id)).envHash).toBe((await envVarsFor(t.db, KEY, s.appId, "production")).hash);
    expect(varsOfSnapshot((await row(id)).envSnapshot, KEY)).toEqual([]);
  }, 120_000);

  it("a failing Dockerfile step that prints a secret leaves it out of the log, the diagnosis and the job's error", async () => {
    const s = await seedApp();
    await setVars(s, { SECRET_VAR: { value: SECRET, secret: true } });
    const dir = await mkdtemp(join(tmpdir(), "nd-envfail-"));
    dataDirs.push(dir);
    await writeFile(join(dir, "Dockerfile"), `FROM busybox:1.36\nARG SECRET_VAR\nRUN echo "boom $SECRET_VAR" && exit 3\n`);
    const id = await seedDeployment(s, dir);
    const err = await run(s, id).then(() => null, (e: unknown) => e as Error);
    expect(err).not.toBeNull();
    const r = await row(id);
    expect(r.status).toBe("failed");
    const everything = JSON.stringify([err!.message, r.failure, (await readLogs({ dataDir: s.dataDir, deploymentId: id })).map((l) => l.text)]);
    expect(everything).toContain("boom ***");
    expect(everything).not.toContain(SECRET);
  }, 120_000);

  slowIt("gives an automatic build the variables as its build environment, secrets included, masking the secret in the log", async () => {
    const s = await seedApp();
    await setVars(s, { PLAIN_VAR: { value: PLAIN }, SECRET_VAR: { value: SECRET, secret: true } });
    const id = await seedDeployment(s, fixture("env-app-auto"));
    images.push(imageTag(s.appId, id));
    await run(s, id);

    expect((await row(id)).status).toBe("starting");
    const text = (await readLogs({ dataDir: s.dataDir, deploymentId: id })).map((l) => l.text);
    // BuildKit prefixes each line with its step ("#12 0.4 ").
    expect(text.filter((l) => l.includes("build sees"))).toEqual([expect.stringContaining(`build sees plain: ${PLAIN}`), expect.stringContaining("build sees secret: ***")]);
    expect(text.join("\n")).not.toContain(SECRET);
  }, 400_000);

  // The broken fixture needs the automatic builder: a cold build of about a minute.
  slowIt("fails the broken fixture with its step, the last lines and the reason in the log, and rethrows", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("broken"));
    await expect(run(s, id)).rejects.toThrow();

    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.image).toBeNull();
    expect(r.failure!.step).toBe("build");
    expect(r.failure).toMatchObject({ kind: "unrecognised", servingDeploymentId: null });
    expect(r.failure!.reason).toMatch(/build: npm run build/);
    expect(r.failure!.lastLines.join("\n")).toMatch(/failed on purpose/);
    expect(r.failure!.nextAction.length).toBeGreaterThan(10);
    expect(r.steps.find((x) => x.name === "build")!.status).toBe("failed");
    expect(r.finishedAt).not.toBeNull();
    expectValidEntity(r);

    const logs = await readLogs({ dataDir: s.dataDir, deploymentId: id });
    expect(logs.at(-1)).toMatchObject({ stream: "system", text: r.failure!.reason });
    expect(existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(true); // a failed build closes its own log (B7)
    expect(await deployJobs()).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
  }, 240_000);

  it("fails a folder nothing recognises, with the hint as the reason", async () => {
    const dir = await newDataDir();
    await writeFile(join(dir, "notes.txt"), "hello");
    const s = await seedApp();
    const id = await seedDeployment(s, dir);
    await expect(run(s, id)).rejects.toThrow();
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ kind: "no_build_method" });
    expect(r.failure!.nextAction).toMatch(/Add a Dockerfile/);
    expect(r.failure!.lastLines.join("\n")).toMatch(/Nothing in .* says how to build this app\. Add a Dockerfile/);
    expectValidEntity(r);
    expect(existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(true); // a failed build closes its own log (B7)
    expect(await deployJobs()).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
  });

  it("fails an unsafe archive cleanly, without leaving anything unpacked", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, rawTar([{ path: "ok.txt", body: "x" }, { path: "../escape.txt", body: "no" }]));
    await expect(run(s, id)).rejects.toThrow();
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure!.lastLines.join("\n")).toMatch(/Pack the folder again/);
    expect(r.failure!.lastLines.join("\n")).toMatch(/\.\./);
    expectValidEntity(r);
    expect(existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(true); // a failed build closes its own log (B7)
    expect(await deployJobs()).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
  });

  it("does nothing for a deployment that is already cancelled", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("dockerfile-app"), "cancelled");
    await run(s, id);
    expect((await row(id)).status).toBe("cancelled");
    expect(await deployJobs()).toHaveLength(0);
    expect(await readLogs({ dataDir: s.dataDir, deploymentId: id })).toEqual([]);
  });

  it("cancels mid-build: status cancelled, no deploy job, no leftover container, working directory removed", async () => {
    const dir = await newDataDir();
    await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\nRUN echo started && sleep 120\nCMD [\"true\"]\n");
    const s = await seedApp();
    const id = await seedDeployment(s, dir);
    const before = new Set((await docker().listContainers({ all: true })).map((c) => c.Id));
    const ctl = new AbortController();
    const done = run(s, id, ctl.signal);
    const target = { dataDir: s.dataDir, deploymentId: id };
    for (let i = 0; i < 1200 && !(await readLogs(target)).some((l) => /sleep 120/.test(l.text)); i++) await sleep(100);
    expect((await row(id)).status).toBe("building");
    ctl.abort();
    await done;

    const r = await row(id);
    expect(r.status).toBe("cancelled");
    expect(r.image).toBeNull();
    expect(r.failure).toMatchObject({ step: "build", kind: "cancelled", servingDeploymentId: null });
    expectValidEntity(r);
    expect((await readLogs(target)).at(-1)?.text).toMatch(/cancelled/i);
    expect(existsSync(join(s.dataDir, "logs", `${id}.closed`))).toBe(true); // a cancelled build closes its own log (B7)
    expect(await deployJobs()).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
    // Other test files start containers too, so look only for this build's own step container (it runs `sleep 120`).
    // The daemon may take a moment to tear it down.
    let leftover: string[] = [];
    for (let i = 0; i < 50; i++) {
      leftover = (await docker().listContainers({ all: true })).filter((c) => !before.has(c.Id) && c.Command.includes("sleep 120")).map((c) => c.Id);
      if (!leftover.length) break;
      await sleep(200);
    }
    expect(leftover).toEqual([]);
  }, 120_000);

  it("B16: a build whose lock connection is lost is stopped and failed with a reason, and the lost connection does not end the process", async () => {
    const dir = await newDataDir();
    await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\nRUN echo started && sleep 120\nCMD [\"true\"]\n");
    const s = await seedApp();
    const id = await seedDeployment(s, dir);
    const done = run(s, id).then(() => undefined, (e: unknown) => e);
    const target = { dataDir: s.dataDir, deploymentId: id };
    for (let i = 0; i < 1200 && !(await readLogs(target)).some((l) => /sleep 120/.test(l.text)); i++) await sleep(100);
    expect((await row(id)).status).toBe("building");
    // Postgres ends the session that holds the app's advisory lock, as a database restart would. Only in this file's own
    // database: pg_locks covers the whole shared Postgres, and ending another file's lock holder fails that file's build.
    await t.db.execute(sql`select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and granted and pid <> pg_backend_pid() and database = (select oid from pg_database where datname = current_database())`);
    await done;
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure!.lastLines.join("\n")).toMatch(/lost its database connection/);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
  }, 120_000);

  it("never builds two deployments of one app at the same time", async () => {
    const s = await seedApp();
    const a = await seedDeployment(s, fixture("dockerfile-app"));
    const b = await seedDeployment(s, fixture("dockerfile-app"));
    images.push(imageTag(s.appId, a), imageTag(s.appId, b));
    await Promise.all([run(s, a), run(s, b)]);
    const spans = [await row(a), await row(b)]
      .map((r) => r.steps.find((x) => x.name === "build")!)
      .map((x) => [Date.parse(x.startedAt!), Date.parse(x.finishedAt!)] as const)
      .sort((x, y) => x[0] - y[0]);
    expect(spans[1]![0]).toBeGreaterThanOrEqual(spans[0]![1]);
    expect(await deployJobs()).toHaveLength(2);
  }, 180_000);

  it("a waiting build can be cancelled before it starts", async () => {
    const s = await seedApp();
    // The first build must still be running when the second is checked: a cached fixture finished within the 600 ms below.
    const slow = await newDataDir();
    await writeFile(join(slow, "Dockerfile"), `FROM busybox:1.36\nRUN echo ${randomBytes(6).toString("hex")} && sleep 8 && mkdir /www\nCMD ["sh", "-c", "exec httpd -f -p 8080 -h /www"]\n`);
    const first = await seedDeployment(s, slow);
    const second = await seedDeployment(s, fixture("dockerfile-app"));
    images.push(imageTag(s.appId, first));
    const ctl = new AbortController();
    const one = run(s, first);
    await sleep(300);
    const two = run(s, second, ctl.signal);
    await sleep(300);
    expect((await row(second)).status).toBe("queued");
    ctl.abort();
    await two;
    await one;
    expect((await row(second)).status).toBe("cancelled");
    expect(existsSync(join(s.dataDir, "logs", `${second}.closed`))).toBe(true);
    expect((await row(first)).status).toBe("starting");
    expect(await deployJobs()).toHaveLength(1);
  }, 120_000);
});

describe("deleting an app while its build is running (B5)", () => {
  it("stops the build and leaves no image, job, log, upload or working directory", async () => {
    const dir = await newDataDir();
    await writeFile(join(dir, "Dockerfile"), "FROM busybox:1.36\nRUN echo started && sleep 120\nCMD [\"true\"]\n");
    const s = await seedApp();
    const id = await seedDeployment(s, dir);
    registerHandler("build", (j, signal) => runBuild({ db: t.db, dataDir: s.dataDir, encryptionKey: KEY }, j, signal));
    const stop = new AbortController();
    const worker = runWorker({ db: t.db, workerId: "test", pollIntervalMs: 50, concurrency: 2, groupLimits: { build: 2 }, signal: stop.signal });
    await enqueueBuild(t.db, { id, organisationId: s.orgId });
    const target = { dataDir: s.dataDir, deploymentId: id };
    for (let i = 0; i < 1200 && !(await readLogs(target)).some((l) => /sleep 120/.test(l.text)); i++) await sleep(100);
    expect((await row(id)).status).toBe("building");

    await removeAppOutsideDatabase(t.db, { dataDir: s.dataDir, caddyAdminUrl: "http://127.0.0.1:1", stopWaitMs: 60_000 }, s.appId, { ...realOps, listRoutes: async () => [] });
    await t.db.delete(app).where(eq(app.id, s.appId));
    stop.abort();
    await worker;

    expect(await listImages({ appId: s.appId })).toHaveLength(0);
    expect(await t.db.select().from(job)).toHaveLength(0);
    expect(existsSync(join(s.dataDir, "logs", `${id}.jsonl`))).toBe(false);
    expect(existsSync(join(s.dataDir, "builds", id))).toBe(false);
    expect(readdirSync(join(s.dataDir, "uploads"))).toEqual([]);
    await expect(docker().getVolume(`nomad-buildcache-${s.appId}`).inspect()).rejects.toMatchObject({ statusCode: 404 });
  }, 120_000);
});

describe("job wiring", () => {
  it("enqueueBuild puts the build job in the build group with the deployment id", async () => {
    const s = await seedApp();
    const id = await seedDeployment(s, fixture("dockerfile-app"));
    const jobId = await enqueueBuild(t.db, { id, organisationId: s.orgId });
    const [j] = await t.db.select().from(job).where(eq(job.id, jobId));
    expect(j).toMatchObject({ type: "build", concurrencyGroup: BUILD_GROUP, payload: { deploymentId: id } });
  });

  it("the default export registers the handler once, from deps", () => {
    const deps = { db: t.db, key: KEY, config: { dataDir: "x" } };
    registerBuildJob(deps);
    expect(() => registerBuildJob(deps)).toThrow(/already registered/);
  });
});
