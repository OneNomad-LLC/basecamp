import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { create } from "tar";
import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { toDeployment } from "../src/api/deployments.ts";
import { uploadPath } from "../src/build/upload.ts";
import { imageTag, runBuild } from "../src/build/build.job.ts";
import { BuildStepError, executePlan, planBuild } from "../src/build/plan.ts";
import { app, deployment, sourceUpload } from "../src/db/schema.ts";
import { docker } from "../src/docker/client.ts";
import { removeImage } from "../src/docker/images.ts";
import { LABEL_APP } from "../src/docker/labels.ts";
import { resetHandlers } from "../src/jobs/queue.ts";
import { readLogs } from "../src/logs/store.ts";
import { withTestApp } from "./app.ts";
import { seedDeployable, seedDeployment, type Deployable } from "./deploy-seed.ts";
import { readEvents } from "./sse.ts";
import { slowIt } from "./slow.ts";

// Build limits (task 1.48): a build has a time limit and a memory limit of its own, separate from the running app's.

const t = withTestApp({ config: { sseHeartbeatMs: 200 } });
const fixtures = resolve(import.meta.dirname, "../../../e2e/fixtures");
const nd = brand.cliCommand;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The build limit in the time-limit tests: well above what a step needs to start, even with a dozen test files using Docker. */
const LIMIT_MS = 20_000;
const images: string[] = [];
const scratch: string[] = [];

beforeEach(async () => {
  await t.reset();
  resetHandlers();
});
afterAll(async () => {
  for (const i of images) await removeImage(i, { force: true }).catch(() => undefined);
  for (const d of scratch) await rm(d, { recursive: true, force: true });
});

async function folder(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `nd-limits-${randomBytes(3).toString("hex")}-`));
  scratch.push(dir);
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, name), body);
  return dir;
}

/** A queued deployment of `s` whose upload is the packed contents of `dir`. */
async function queue(s: Deployable, userId: string, dir: string, index = 0) {
  const dataDir = t.deps.config.dataDir;
  const uploadId = newId(idPrefixes.sourceUpload);
  await mkdir(join(dataDir, "uploads"), { recursive: true });
  await create({ gzip: true, file: uploadPath(dataDir, uploadId), cwd: dir }, readdirSync(dir));
  await t.db.insert(sourceUpload).values({ id: uploadId, organisationId: s.app.organisationId, appId: s.app.id, storagePath: `uploads/${uploadId}.tar.gz`, sizeBytes: 1 });
  const row = await seedDeployment(t.db, s, userId, { status: "queued", sourceUploadId: uploadId, index });
  images.push(imageTag(s.app.id, row.id));
  return row.id;
}

const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const run = (id: string, over: { timeoutMs?: number } = {}, signal = new AbortController().signal) =>
  runBuild({ db: t.db, dataDir: t.deps.config.dataDir, encryptionKey: t.deps.key, ...over }, { payload: { deploymentId: id } }, signal);

/** The row as the API would show it: it must satisfy the public entity. */
function expectValidEntity(r: Awaited<ReturnType<typeof row>>) {
  const parsed = deploymentSchema.safeParse(toDeployment(r, { url: null, logs: true, environmentKind: "production", actors: { users: new Map(), tokens: new Map() } }));
  expect(parsed.error?.issues).toBeUndefined();
}

// The ENV line differs every run, so the daemon never answers a step from its cache: these tests need the steps to run.
const nonce = () => `ENV NONCE=${randomBytes(6).toString("hex")}`;
const sleeper = (seconds: number) => `FROM busybox:1.36\n${nonce()}\nRUN echo started && sleep ${seconds}\nCMD ["true"]\n`;
const quick = `FROM busybox:1.36\nRUN echo ok\nCMD ["true"]\n`;
/** A step that holds about this many megabytes in a shell variable (a plain pipeline would exit 0 after its `tail` was killed). */
const hungry = (mb: number) =>
  ["FROM busybox:1.36", nonce(), String.raw`RUN a=$(head -c ${mb * 1_000_000} /dev/zero | tr "\0" a); echo $` + "{#a}", 'CMD ["true"]', ""].join("\n");

async function waitForLog(id: string, re: RegExp, ms = 90_000) {
  const target = { dataDir: t.deps.config.dataDir, deploymentId: id };
  for (let i = 0; i < ms / 100 && !(await readLogs(target)).some((l) => re.test(l.text)); i++) await sleep(100);
}

/** Containers that are not in `before` and match `test`, polled a while because the daemon takes a moment to tear down. */
async function leftovers(before: Set<string>, test: (c: { Command: string; Names: string[]; Labels: Record<string, string> }) => boolean) {
  let found: string[] = [];
  for (let i = 0; i < 50; i++) {
    found = (await docker().listContainers({ all: true })).filter((c) => !before.has(c.Id) && test(c)).map((c) => c.Id);
    if (!found.length) break;
    await sleep(200);
  }
  return found;
}
const containerIds = async () => new Set((await docker().listContainers({ all: true })).map((c) => c.Id));

describe("the build time limit", () => {
  it("stops a build that never finishes, fails the deployment with its own kind, frees the slot and leaves production alone", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const live = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 0 });
    const id = await queue(s, owner.userId, await folder({ Dockerfile: sleeper(600) }), 1);
    const before = await containerIds();
    const startedAt = Date.now();
    // A limit the step can start inside on a loaded machine, and far shorter than the 600 s the step wants.
    await expect(run(id, { timeoutMs: LIMIT_MS })).rejects.toThrow();
    // Stopped at the limit, not after the 600 s the step wanted.
    expect(Date.now() - startedAt).toBeLessThan(LIMIT_MS + 120_000);

    const r = await row(id);
    expect(r.status).toBe("failed"); // not "cancelled": nobody cancelled it
    expect(r.image).toBeNull();
    expect(r.finishedAt).not.toBeNull();
    expect(r.steps.find((x) => x.name === "build")!.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "build", kind: "build_timeout", servingDeploymentId: live.id, command: `${nd} logs web --deployment ${id}` });
    expect(r.failure!.reason).toMatch(new RegExp(`^The build ran for \\d+ seconds? and was stopped at its time limit of ${LIMIT_MS / 1000} seconds\\.`));
    expect(r.failure!.reason).toContain(`Production is unaffected: ${live.id} is still serving traffic.`);
    expect(r.failure!.nextAction).toMatch(/short of memory/);
    expect(r.failure!.nextAction).toMatch(/waiting for input or for the network/);
    expect(r.failure!.nextAction).toContain(`${nd} apps set web --build-memory 2048 && ${nd} deploy --prod`);
    expect(r.failure!.lastLines.join("\n")).toContain("started");
    expectValidEntity(r);
    // The deployment it was meant to replace still serves.
    expect((await row(live.id)).status).toBe("live");

    // Nothing of the build is left running: not the step container, and the working directory is gone.
    expect(await leftovers(before, (c) => c.Command.includes("sleep 600"))).toEqual([]);
    expect(existsSync(join(t.deps.config.dataDir, "builds", id))).toBe(false);
    expect((await t.db.select().from(app))[0]!.id).toBe(s.app.id);

    // The log ends with the reason and is closed by the build job itself (B7), so a follower is not left hanging:
    // the stream ends with `failed`.
    const logs = await readLogs({ dataDir: t.deps.config.dataDir, deploymentId: id });
    expect(logs.at(-1)).toMatchObject({ stream: "system", text: r.failure!.reason });
    expect(existsSync(join(t.deps.config.dataDir, "logs", `${id}.closed`))).toBe(true);
    const base = await t.listen();
    const token = await t.tokenFor(owner, { scopes: ["logs:read"] });
    const res = await fetch(`${base}/v1/deployments/${id}/logs/stream`, { headers: token.headers });
    const events = await readEvents(res);
    expect(events.at(-1)).toEqual({ event: "end", data: { reason: "failed" } });
    expect(events.some((e) => e.event === "log" && /time limit/.test((e.data as { line: string }).line))).toBe(true);

    // The build slot is free: the app's own lock (another build of the same app) and another app both start at once.
    const again = await queue(s, owner.userId, await folder({ Dockerfile: quick }), 2);
    await run(again);
    expect((await row(again)).status).toBe("starting");
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "other", appSlug: "other" });
    const otherId = await queue(other, owner.userId, await folder({ Dockerfile: quick }));
    await run(otherId);
    expect((await row(otherId)).status).toBe("starting");
  }, 300_000);

  it("starts the clock when the build starts, not while it waits behind another build of the same app", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    // The limit is generous next to the second build's own few seconds, even on a loaded machine; the first build holds
    // the app's lock for longer than the limit, so the second waits longer than its limit and must still not be stopped.
    const first = await queue(s, owner.userId, await folder({ Dockerfile: sleeper(LIMIT_MS / 1000 + 12) }), 0);
    const second = await queue(s, owner.userId, await folder({ Dockerfile: quick }), 1);
    const started = Date.now();
    const one = run(first);
    await waitForLog(first, /started/);
    expect((await row(first)).status).toBe("building");
    // Waits (still queued) for the first build's lock, then builds in a moment: the limit is shorter than the wait.
    await run(second, { timeoutMs: LIMIT_MS });
    const waited = Date.now() - started;
    await one;
    expect(waited).toBeGreaterThan(LIMIT_MS); // the test only means something if the wait was longer than the limit
    const r = await row(second);
    expect(r.status).toBe("starting");
    expect(r.failure).toBeNull();
    expect((await row(first)).status).toBe("starting");
  }, 300_000);

  it("a cancel still ends as cancelled, and is not mistaken for the time limit", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    const id = await queue(s, owner.userId, await folder({ Dockerfile: sleeper(600) }));
    const ctl = new AbortController();
    const done = run(id, { timeoutMs: 60_000 }, ctl.signal);
    await waitForLog(id, /started/);
    ctl.abort();
    await done;
    const r = await row(id);
    expect(r.status).toBe("cancelled");
    expect(r.failure).toMatchObject({ kind: "cancelled" });
  }, 240_000);

  slowIt("stops the automatic builder's container at the limit too, whichever step it was in", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    await t.db.update(app).set({ buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: "sleep 600", startCommand: null } }).where(eq(app.id, s.app.id));
    const id = await queue(s, owner.userId, await folder({ "package.json": JSON.stringify({ name: "slow", version: "1.0.0", scripts: { start: "node -e 0" } }) }));
    const before = await containerIds();
    await expect(run(id, { timeoutMs: 60_000 })).rejects.toThrow();
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({ step: "build", kind: "build_timeout" });
    expectValidEntity(r);
    expect(await leftovers(before, (c) => c.Labels[LABEL_APP] === s.app.id)).toEqual([]);
    expect(existsSync(join(t.deps.config.dataDir, "builds", id))).toBe(false);
  }, 240_000);
});

describe("the build memory limit", () => {
  it("a build over its own memory limit is diagnosed as a build out-of-memory, with the command that raises the build limit", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    await t.db.update(app).set({
      buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null, buildMemoryLimitMb: 256 },
    }).where(eq(app.id, s.app.id));
    const id = await queue(s, owner.userId, await folder({ Dockerfile: hungry(700) }));
    await expect(run(id)).rejects.toThrow();
    const r = await row(id);
    expect(r.status).toBe("failed");
    expect(r.failure).toMatchObject({
      step: "build", kind: "build_out_of_memory",
      command: `${nd} apps set web --build-memory 1024 && ${nd} deploy --prod`,
    });
    expect(r.failure!.reason).toContain("build memory limit is 256 MB");
    expect(r.failure!.reason).not.toContain("512 MB"); // the app's own limit is not the one named
    expect(r.configSnapshot).toMatchObject({ memoryLimitMb: 512, buildLimits: { memoryLimitMb: 256, timeoutMinutes: 30 } });
    expectValidEntity(r);
  }, 240_000);

  it("the running app's memory limit has no effect on a build: a tiny app limit builds under the default build limit", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId);
    await t.db.update(app).set({ memoryLimitMb: 64 }).where(eq(app.id, s.app.id));
    const dir = await folder({ Dockerfile: hungry(120) });
    const id = await queue(s, owner.userId, dir);
    // The control: the same Dockerfile does not fit in 64 MB (the old behaviour, the build under the app's limit).
    const plan = await planBuild(dir);
    const control = await executePlan(plan, { contextDir: dir, tag: `nd-test/limits-${randomBytes(3).toString("hex")}:1`, owner: { appId: s.app.id }, limits: { cpus: 1, memoryBytes: 64 * 1024 * 1024 } }).catch((e: unknown) => e);
    expect(control).toBeInstanceOf(BuildStepError);

    await run(id);
    const r = await row(id);
    expect(r.status).toBe("starting");
    expect(r.image).toBe(imageTag(s.app.id, id));
    // An app saved without the build settings (the seed has none) gets the server defaults, and the snapshot says so.
    expect(r.configSnapshot).toMatchObject({ memoryLimitMb: 64, buildLimits: { memoryLimitMb: 1024, timeoutMinutes: 30 } });
    expectValidEntity(r);
  }, 240_000);

  slowIt("the Next.js fixture builds with default settings", async () => {
    const owner = await t.signedInOwner();
    const s = await seedDeployable(t.db, owner.organisationId); // 512 MB app limit, no build limits: the defaults
    const id = await queue(s, owner.userId, join(fixtures, "nextjs"));
    // Sample the builder's memory while it works (cgroup v2: `usage` includes file cache, `anon` does not).
    let peakUsage = 0;
    let peakAnon = 0;
    let sampling = true;
    const sampler = (async () => {
      while (sampling) {
        const builders = await docker().listContainers({ filters: { label: [`${LABEL_APP}=${s.app.id}`] } }).catch(() => []);
        for (const b of builders) {
          const st = await docker().getContainer(b.Id).stats({ stream: false }).catch(() => undefined) as { memory_stats?: { usage?: number; stats?: { anon?: number } } } | undefined;
          peakUsage = Math.max(peakUsage, st?.memory_stats?.usage ?? 0);
          peakAnon = Math.max(peakAnon, st?.memory_stats?.stats?.anon ?? 0);
        }
        await sleep(1500);
      }
    })();
    const started = Date.now();
    try {
      await run(id);
    } finally {
      sampling = false;
      await sampler;
    }
    const seconds = Math.round((Date.now() - started) / 1000);
    const r = await row(id);
    console.log(`nextjs build under default limits: ${seconds}s, builder peak usage ${Math.round(peakUsage / 1048576)} MiB, peak anonymous ${Math.round(peakAnon / 1048576)} MiB, status ${r.status}`);
    expect(r.failure).toBeNull();
    expect(r.status).toBe("starting");
    expect(r.configSnapshot).toMatchObject({ buildLimits: { memoryLimitMb: 1024, timeoutMinutes: 30 } });
    expectValidEntity(r);
  }, 600_000);
});
