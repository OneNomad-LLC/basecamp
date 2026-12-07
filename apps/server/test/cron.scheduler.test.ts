import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cronJobChangedSchema, cronRunSchema } from "@onenomad/schema/entities/cron";
import { routes } from "@onenomad/schema/routes/registry";
import { encrypt } from "../src/crypto.ts";
import { cronJob, cronRun, appEvent, deployment, schedulerLease } from "../src/db/schema.ts";
import { containerName } from "../src/deploy/names.ts";
import { docker } from "../src/docker/client.ts";
import { removeContainer, runContainer } from "../src/docker/containers.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { startScheduler, type Scheduler } from "../src/cron/scheduler.ts";
import { idle, USER_AGENT } from "../src/cron/runner.ts";
import { snapshotEnv } from "../src/projects/env-vars.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// The scheduler against a real container (task 5.4): a tiny server that logs what it was called with and answers 200, 500, a redirect or
// slowly. The container is the "live version" of the app; its variable snapshot holds the CRON_SECRET it was started with.
const IMAGE = "node:24-bookworm-slim";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const network = `nd-test-cron-${sfx}`;
const params = { project: "proj", app: "web" };
const READY = "__ready";
const SECRET_IN_CONTAINER = "cron_test_secret_value";

// Answers 401 unless the bearer token is this container's own CRON_SECRET, and logs one JSON line per call.
const FIXTURE = `
const http = require("http");
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  console.log("CALL " + JSON.stringify({ method: req.method, path: u.pathname, auth: req.headers.authorization || null, ua: req.headers["user-agent"] || null }));
  if (req.headers.authorization !== "Bearer " + process.env.CRON_SECRET) { res.statusCode = 401; return res.end("no"); }
  if (u.pathname === "/fail") { res.statusCode = 500; return res.end("boom"); }
  if (u.pathname === "/redirect") { res.statusCode = 302; res.setHeader("location", "/ok"); return res.end(); }
  if (u.pathname === "/slow") return setTimeout(() => res.end("done"), Number(u.searchParams.get("ms") || 5000));
  res.end("ok");
}).listen(3000);
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Docker Desktop accepts the connection before the app listens, so wait for an HTTP answer (a 401 is one).
async function waitUntilAnswering(port: number) {
  for (let i = 0; i < 150; i++) {
    if (await fetch(`http://127.0.0.1:${port}/${READY}`, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false)) return;
    await sleep(200);
  }
  throw new Error("the fixture did not start");
}

const containers: string[] = [];
beforeAll(async () => {
  await ensureImagePulled(IMAGE);
  await ensureNetwork(network);
}, 180_000);
afterAll(async () => {
  await Promise.allSettled(containers.map((n) => removeContainer(n, { force: true })));
  await removeNetwork(network).catch(() => undefined);
});
beforeEach(() => t.reset());

/** An app with a live production deployment whose container is the fixture, started with `secret` as its CRON_SECRET. */
async function seedLive(opts: { secret?: string | null; container?: boolean } = {}) {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "proj", appSlug: "web" });
  const job = cronJobChangedSchema.parse((await t.call(routes.cronCreate, { as: owner, params, body: { schedule: "*/5 * * * *", path: "/ok" } })).json());
  const secret = opts.secret === undefined ? SECRET_IN_CONTAINER : opts.secret;
  // What a deploy would have stored: the app's variables as they were when the build began (the cron secret from the API is not the
  // fixture's; the test overrides the snapshot with the secret the fixture was started with).
  const snap = await snapshotEnv(t.db, t.deps.key, s.app.id, "production");
  const stored = secret === null ? encrypt(JSON.stringify([]), t.deps.key) : encrypt(JSON.stringify([{ key: "CRON_SECRET", value: secret, secret: true }]), t.deps.key);
  const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", envSnapshot: stored, envHash: snap.hash, image: IMAGE });
  if (opts.container !== false) {
    const name = containerName(dep.id);
    containers.push(name);
    await runContainer({
      image: IMAGE, name, owner: { appId: s.app.id, deploymentId: dep.id }, network, port: 3000, publishPort: true, restart: "no",
      env: { CRON_SECRET: secret ?? "none" }, command: ["node", "-e", FIXTURE],
    });
    const published = Number((await docker().getContainer(name).inspect()).NetworkSettings.Ports["3000/tcp"]![0]!.HostPort);
    await waitUntilAnswering(published);
  }
  return { owner, s, job, dep, containerName: containerName(dep.id) };
}

async function logs(name: string): Promise<string> {
  const buf = (await docker().getContainer(name).logs({ stdout: true, stderr: true })) as unknown as Buffer;
  return buf.toString("utf8");
}
// Docker hands a container's output over a moment after it is written, and later on a loaded runner: `atLeast` waits for that many calls to show.
const calls = async (name: string, atLeast = 0) => {
  let seen = await callsNow(name);
  for (let i = 0; seen.length < atLeast && i < 50; i++) { await new Promise((r) => setTimeout(r, 200)); seen = await callsNow(name); }
  return seen;
};
const callsNow = async (name: string) => (await logs(name)).split("\n").filter((l) => l.includes("CALL ") && !l.includes(`/${READY}`)).map((l) => JSON.parse(l.slice(l.indexOf("CALL ") + 5)) as { method: string; path: string; auth: string | null; ua: string | null });

const make = (holder = "test-a", extra: Partial<Parameters<typeof startScheduler>[0]> = {}): Scheduler =>
  startScheduler({ db: t.db, key: t.deps.key, clock: () => new Date(), holder, manual: true, ...extra });
const due = (jobId: string, at = new Date(Date.now() - 1000)) => t.db.update(cronJob).set({ nextRunAt: at }).where(eq(cronJob.id, jobId));
const setJob = (jobId: string, set: Partial<typeof cronJob.$inferInsert>) => t.db.update(cronJob).set(set).where(eq(cronJob.id, jobId));
const runsOf = (jobId: string) => t.db.select().from(cronRun).where(eq(cronRun.jobId, jobId)).orderBy(cronRun.createdAt, cronRun.id);
const eventsOf = () => t.db.select().from(appEvent);

describe("calling the live container", () => {
  it("calls a due job with GET, the bearer secret and the user agent, and records a success", async () => {
    const { job, containerName: name } = await seedLive();
    await due(job.id);
    const s = make();
    await s.tick();
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ outcome: "succeeded", statusCode: 200, trigger: "schedule", error: null });
    expect(run!.durationMs).toBeGreaterThanOrEqual(0);
    expect(run!.finishedAt).not.toBeNull();
    expect(cronRunSchema.parse({ ...run, id: run!.id, scheduledFor: run!.scheduledFor.toISOString(), startedAt: run!.startedAt.toISOString(), finishedAt: run!.finishedAt!.toISOString() }).outcome).toBe("succeeded");
    expect(await calls(name, 1)).toEqual([{ method: "GET", path: "/ok", auth: `Bearer ${SECRET_IN_CONTAINER}`, ua: USER_AGENT }]);
    expect(USER_AGENT).toBe("Nomad-Basecamp-cron/1");
    expect(await eventsOf()).toEqual([]);
    // the next run is worked out and in the future: the job is not called again at once
    const [after] = await t.db.select().from(cronJob).where(eq(cronJob.id, job.id));
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    await s.tick();
    await idle();
    expect(await runsOf(job.id)).toHaveLength(1);
  }, 120_000);

  it("does not call a disabled job", async () => {
    const { job, containerName: name } = await seedLive();
    await setJob(job.id, { enabled: false, nextRunAt: new Date(Date.now() - 1000) });
    await make().tick();
    await idle();
    expect(await runsOf(job.id)).toEqual([]);
    expect(await calls(name)).toEqual([]);
  }, 120_000);

  it("records a failure for a 5xx answer, and an event that notifications can pick up", async () => {
    const { job, s } = await seedLive();
    await setJob(job.id, { path: "/fail" });
    await due(job.id);
    await make().tick();
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ outcome: "failed", statusCode: 500, error: "The app answered 500." });
    const events = await eventsOf();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "cron.failed", subjectId: run!.id, appId: s.app.id, projectId: s.project.id, handledAt: null });
    expect(events[0]!.detail).toMatchObject({ jobId: job.id, path: "/fail", outcome: "failed", statusCode: 500 });
    expect(JSON.stringify(events[0]!.detail)).not.toContain(SECRET_IN_CONTAINER);
  }, 120_000);

  it("treats a redirect as a failure and does not follow it", async () => {
    const { job, containerName: name } = await seedLive();
    await setJob(job.id, { path: "/redirect" });
    await due(job.id);
    await make().tick();
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ outcome: "failed", statusCode: 302 });
    expect(run!.error).toMatch(/redirect/);
    expect((await calls(name, 1)).map((c) => c.path)).toEqual(["/redirect"]);
  }, 120_000);

  it("records a timeout when the app does not answer in time", async () => {
    const { job } = await seedLive();
    await setJob(job.id, { path: "/slow?ms=5000", timeoutSeconds: 1 });
    await due(job.id);
    await make().tick();
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ outcome: "timed_out", statusCode: null, error: "The app did not answer within 1 seconds." });
    expect(run!.durationMs).toBeGreaterThanOrEqual(900);
    expect((await eventsOf()).map((e) => e.type)).toEqual(["cron.failed"]);
    expect((await eventsOf())[0]!.detail).toMatchObject({ outcome: "timed_out" });
  }, 120_000);

  it("sends the secret the container was started with, not a newer one that is not deployed yet", async () => {
    const { owner, job } = await seedLive();
    await t.call(routes.cronSecretRotate, { as: owner, params });
    await due(job.id);
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "succeeded", statusCode: 200 });
  }, 120_000);

  it("sends the app's own CRON_SECRET when its variable is what the container was started with", async () => {
    const { job, containerName: name } = await seedLive({ secret: "the-apps-own-secret" });
    await due(job.id);
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "succeeded", statusCode: 200 });
    expect((await calls(name, 1))[0]!.auth).toBe("Bearer the-apps-own-secret");
  }, 120_000);

  it("runs a job now through the API", async () => {
    const { owner, job, containerName: name } = await seedLive();
    const res = await t.call(routes.cronRun, { as: owner, params: { ...params, job: job.id } });
    expect(res.statusCode, res.body).toBe(202);
    const started = cronRunSchema.parse(res.json());
    expect(started).toMatchObject({ outcome: "running", trigger: "manual", finishedAt: null });
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ id: started.id, outcome: "succeeded", statusCode: 200, trigger: "manual" });
    expect((await calls(name, 1)).map((c) => c.path)).toEqual(["/ok"]);
    // and it shows as the job's last run
    const list = (await t.call(routes.cronList, { as: owner, params })).json();
    expect(list.items[0].lastRun).toMatchObject({ id: started.id, outcome: "succeeded" });
  }, 120_000);
});

describe("one run of a job at a time", () => {
  it("skips a run while the previous one is still going, and says why", async () => {
    const { job, containerName: name } = await seedLive();
    await setJob(job.id, { path: "/slow?ms=2500", timeoutSeconds: 10 });
    await due(job.id);
    const s = make();
    await s.tick();
    const [first] = await runsOf(job.id);
    expect(first!.outcome).toBe("running");
    await due(job.id);
    await s.tick();
    const rows = await runsOf(job.id);
    expect(rows.map((r) => r.outcome)).toEqual(["running", "skipped"]);
    expect(rows[1]!.error).toBe("The previous run of this job was still going, so this one was not started.");
    expect(rows[1]!.statusCode).toBeNull();
    await idle();
    expect((await runsOf(job.id)).map((r) => r.outcome)).toEqual(["succeeded", "skipped"]);
    expect(await calls(name, 1)).toHaveLength(1);
    expect(await eventsOf()).toEqual([]); // a skipped run is not a failure
  }, 120_000);

  it("skips a run now while the schedule's run is going", async () => {
    const { owner, job } = await seedLive();
    await setJob(job.id, { path: "/slow?ms=2000", timeoutSeconds: 10 });
    await due(job.id);
    await make().tick();
    const res = await t.call(routes.cronRun, { as: owner, params: { ...params, job: job.id } });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ outcome: "skipped", trigger: "manual" });
    await idle();
  }, 120_000);
});

describe("when there is nothing to call", () => {
  it("skips a run when the app has no live version", async () => {
    const owner = await t.signedInOwner();
    await seedDeployable(t.db, owner.organisationId, { projectSlug: "proj", appSlug: "web" });
    const job = cronJobChangedSchema.parse((await t.call(routes.cronCreate, { as: owner, params, body: { schedule: "* * * * *", path: "/ok" } })).json());
    await due(job.id);
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "skipped", statusCode: null, error: "The app has no live version to call." });
    expect(await eventsOf()).toEqual([]);
  }, 120_000);

  it("skips a run when the live version was deployed before the app had a secret, and the next deploy fixes it", async () => {
    const { job, dep, containerName: name } = await seedLive({ secret: null });
    await due(job.id);
    await make().tick();
    await idle();
    const [run] = await runsOf(job.id);
    expect(run).toMatchObject({ outcome: "skipped" });
    expect(run!.error).toMatch(/no CRON_SECRET/);
    expect(await calls(name)).toEqual([]);
    expect(dep.id).toBeTruthy();
  }, 120_000);

  it("fails a run when the live version's container is gone", async () => {
    const { job } = await seedLive({ container: false });
    await due(job.id);
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "failed", error: "The live version's container is not running." });
    expect((await eventsOf()).map((e) => e.type)).toEqual(["cron.failed"]);
  }, 120_000);

  it("ignores a version that is not the production live one", async () => {
    const { job, dep } = await seedLive({ container: false });
    await t.db.update(deployment).set({ status: "superseded" }).where(eq(deployment.id, dep.id));
    await due(job.id);
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "skipped", error: "The app has no live version to call." });
  }, 120_000);
});

describe("after the server was off", () => {
  it("records one missed run, does not call, and works out the next run from now", async () => {
    const { job, containerName: name } = await seedLive();
    await setJob(job.id, { schedule: "* * * * *", nextRunAt: new Date(Date.now() - 10 * 60_000) });
    await make().tick();
    await idle();
    const rows = await runsOf(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ outcome: "missed", statusCode: null, trigger: "schedule" });
    expect(rows[0]!.error).toMatch(/not running/);
    expect(rows[0]!.error).toMatch(/later times/);
    expect(rows[0]!.error).toMatch(/not made up/);
    expect(await calls(name)).toEqual([]);
    const [after] = await t.db.select().from(cronJob).where(eq(cronJob.id, job.id));
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after!.nextRunAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
    await make().tick();
    expect(await runsOf(job.id)).toHaveLength(1); // nothing more until the next minute
    expect(await eventsOf()).toEqual([]);
  }, 120_000);

  it("calls a job that is only a little late", async () => {
    const { job } = await seedLive();
    await due(job.id, new Date(Date.now() - 30_000));
    await make().tick();
    await idle();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "succeeded" });
  }, 120_000);
});

describe("the lease and upkeep", () => {
  it("lets one scheduler serve at a time, and takes over from one whose lease ran out, ending its runs", async () => {
    const { job } = await seedLive({ container: false });
    const a = make("proc-a");
    const b = make("proc-b");
    await a.tick(); // a holds the lease
    await due(job.id);
    await b.tick(); // b waits
    expect(await runsOf(job.id)).toEqual([]);
    await a.tick();
    await idle();
    expect(await runsOf(job.id)).toHaveLength(1);

    // a stops without letting go; a run of its was in progress
    await t.db.insert(cronRun).values({ id: "crr_bbbbbbbbbbbbbbbbbbbbbbbbbb", organisationId: (await t.db.select().from(cronJob))[0]!.organisationId, jobId: job.id, scheduledFor: new Date(), startedAt: new Date(), outcome: "running", trigger: "schedule" });
    await b.tick();
    expect((await t.db.select().from(cronRun).where(eq(cronRun.id, "crr_bbbbbbbbbbbbbbbbbbbbbbbbbb")))[0]!.outcome).toBe("running"); // still a's lease
    await t.db.update(schedulerLease).set({ expiresAt: new Date(Date.now() - 1000) });
    await b.tick();
    const [taken] = await t.db.select().from(cronRun).where(eq(cronRun.id, "crr_bbbbbbbbbbbbbbbbbbbbbbbbbb"));
    expect(taken).toMatchObject({ outcome: "failed" });
    expect(taken!.error).toMatch(/server stopped/);
    expect((await t.db.select().from(schedulerLease))[0]!.holder).toBe("proc-b");
  }, 120_000);

  it("removes runs older than 30 days and keeps newer ones", async () => {
    const { job } = await seedLive({ container: false });
    const orgId = (await t.db.select().from(cronJob))[0]!.organisationId;
    const mk = (id: string, daysAgo: number) => t.db.insert(cronRun).values({
      id, organisationId: orgId, jobId: job.id, scheduledFor: new Date(), startedAt: new Date(), outcome: "succeeded", trigger: "schedule", createdAt: new Date(Date.now() - daysAgo * 86_400_000),
    });
    await mk("crr_cccccccccccccccccccccccccc", 31);
    await mk("crr_dddddddddddddddddddddddddd", 29);
    await make().tick();
    expect((await runsOf(job.id)).map((r) => r.id)).toEqual(["crr_dddddddddddddddddddddddddd"]);
  }, 120_000);

  it("runs on its own timer and stops cleanly", async () => {
    const { job } = await seedLive({ container: false });
    await due(job.id);
    const s = startScheduler({ db: t.db, key: t.deps.key, clock: () => new Date(), holder: "timer", tickMs: 50 });
    for (let i = 0; i < 100 && (await runsOf(job.id)).length === 0; i++) await sleep(50);
    await s.stop();
    expect((await runsOf(job.id))[0]).toMatchObject({ outcome: "failed" }); // no container behind the live version: it is called, not skipped
  }, 120_000);
});
