import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { cronJobChangedSchema, cronJobListSchema, cronLimits, cronRunSchema, cronSecretSchema } from "@onenomad/schema/entities/cron";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, cronJob, cronRun, cronSecret, projectMember } from "../src/db/schema.ts";
import { decrypt } from "../src/crypto.ts";
import { envVarsFor, snapshotEnv, varsOfSnapshot } from "../src/projects/env-vars.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// The cron job routes (task 5.4): create, list, change, delete, run now, the runs, the secret. The scheduler and the real
// calls are in cron.scheduler.test.ts.
const t = withTestApp();
beforeEach(() => t.reset());

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, member };
}
const params = { project: "shop", app: "web" };
const body = { schedule: "*/15 * * * *", path: "/api/cron/cleanup" };
const create = (as: Credentials, b: Record<string, unknown> = body, query: { dryRun?: boolean } = {}) => t.call(routes.cronCreate, { as, params, body: b as never, query });
const list = (as: Credentials) => t.call(routes.cronList, { as, params });
const update = (as: Credentials, job: string, b: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.cronUpdate, { as, params: { ...params, job }, body: b as never, query });
const remove = (as: Credentials, job: string, query: { dryRun?: boolean } = {}) => t.call(routes.cronDelete, { as, params: { ...params, job }, query });
const actions = async () => (await t.db.select({ a: auditEvent.action }).from(auditEvent).orderBy(auditEvent.createdAt)).map((r) => r.a).filter((a) => a.startsWith("cron."));

describe("creating a job", () => {
  it("makes a job with its next run and the defaults", async () => {
    const { owner } = await seed();
    const res = await create(owner);
    expect(res.statusCode, res.body).toBe(201);
    const job = cronJobChangedSchema.parse(res.json());
    expect(job).toMatchObject({ schedule: "*/15 * * * *", timeZone: "UTC", path: "/api/cron/cleanup", enabled: true, source: "api", timeoutSeconds: 60, lastRun: null, note: null });
    expect(new Date(job.nextRunAt!).getUTCMinutes() % 15).toBe(0);
    expect(new Date(job.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
    expect(job.updatedBy).toMatchObject({ type: "user", userId: owner.userId });
    expect(cronJobListSchema.parse((await list(owner)).json()).items.map((j) => j.id)).toEqual([job.id]);
    expect(await actions()).toEqual(["cron.create"]);
  });

  it("makes the app's secret with the first job, once, encrypted", async () => {
    const { owner, s } = await seed();
    await create(owner);
    const [first] = await t.db.select().from(cronSecret).where(eq(cronSecret.appId, s.app.id));
    expect(first!.secret).toMatch(/^v1:/);
    expect(decrypt(first!.secret, t.deps.key)).toMatch(/^cron_/);
    await create(owner, { ...body, path: "/second" });
    const [again] = await t.db.select().from(cronSecret).where(eq(cronSecret.appId, s.app.id));
    expect(again!.secret).toBe(first!.secret);
  });

  it("reads the schedule in the time zone given", async () => {
    const { owner } = await seed();
    const job = cronJobChangedSchema.parse((await create(owner, { schedule: "0 9 * * *", timeZone: "Asia/Kolkata", path: "/x" })).json());
    expect(job.timeZone).toBe("Asia/Kolkata");
    expect(new Date(job.nextRunAt!).toISOString().slice(11, 19)).toBe("03:30:00");
  });

  it("keeps a disabled job without a next run", async () => {
    const { owner } = await seed();
    const job = cronJobChangedSchema.parse((await create(owner, { ...body, enabled: false })).json());
    expect(job).toMatchObject({ enabled: false, nextRunAt: null });
  });

  it.each([
    ["a seconds field", { schedule: "*/5 * * * * *", path: "/x" }, "schedule"],
    ["a schedule that never runs", { schedule: "0 0 31 2 *", path: "/x" }, "schedule"],
    ["an unknown macro", { schedule: "@reboot", path: "/x" }, "schedule"],
    ["an unknown time zone", { schedule: "* * * * *", timeZone: "Mars/Olympus", path: "/x" }, "timeZone"],
    ["a path with a host", { schedule: "* * * * *", path: "//evil.example.com/x" }, "path"],
    ["a full address", { schedule: "* * * * *", path: "https://evil.example.com/x" }, "path"],
    ["a path with a space", { schedule: "* * * * *", path: "/a b" }, "path"],
    ["a timeout above five minutes", { schedule: "* * * * *", path: "/x", timeoutSeconds: 301 }, "timeoutSeconds"],
  ])("refuses %s", async (_what, b, field) => {
    const { owner } = await seed();
    const res = await create(owner, b);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().detail.issues.map((i: { path: string }) => i.path)).toContain(field);
    expect(await t.db.select().from(cronJob)).toHaveLength(0);
    expect(await t.db.select().from(cronSecret)).toHaveLength(0);
  });

  it("allows 20 jobs an app and refuses the 21st", async () => {
    const { owner } = await seed();
    for (let i = 0; i < cronLimits.jobsPerApp; i++) expect((await create(owner, { ...body, path: `/job/${i}` })).statusCode).toBe(201);
    const res = await create(owner, { ...body, path: "/one-too-many" });
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatchObject({ reason: "too_many_cron_jobs", limit: 20 });
    const dry = await create(owner, { ...body, path: "/one-too-many" }, { dryRun: true });
    expect(dry.statusCode).toBe(409);
  });

  it("changes nothing on a dry run", async () => {
    const { owner } = await seed();
    const res = await create(owner, body, { dryRun: true });
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => w.action)).toEqual(["create cron job", "create the app's CRON_SECRET"]);
    expect(plan.warnings.join(" ")).toMatch(/next deploy/);
    expect(await t.db.select().from(cronJob)).toHaveLength(0);
    expect(await t.db.select().from(cronSecret)).toHaveLength(0);
    expect(await actions()).toEqual([]);
  });
});

describe("changing and deleting", () => {
  it("changes the fields given and works out the next run from now", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    // Minute 7 is never one of every-15-minutes' runs, so the next run differs at any time of day (03:00 London and the quarter hour once matched).
    const res = await update(owner, made.id, { schedule: "7 3 * * *", timeZone: "Europe/London", timeoutSeconds: 120 });
    expect(res.statusCode, res.body).toBe(200);
    const job = cronJobChangedSchema.parse(res.json());
    expect(job).toMatchObject({ schedule: "7 3 * * *", timeZone: "Europe/London", timeoutSeconds: 120, path: "/api/cron/cleanup" });
    expect(job.nextRunAt).not.toBe(made.nextRunAt);
    expect(await actions()).toEqual(["cron.create", "cron.update"]);
  });

  it("turns a job off and on", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    expect(cronJobChangedSchema.parse((await update(owner, made.id, { enabled: false })).json())).toMatchObject({ enabled: false, nextRunAt: null });
    const on = cronJobChangedSchema.parse((await update(owner, made.id, { enabled: true })).json());
    expect(on.enabled).toBe(true);
    expect(new Date(on.nextRunAt!).getTime()).toBeGreaterThan(Date.now());
  });

  it("keeps the next run when only the path changes", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    expect(cronJobChangedSchema.parse((await update(owner, made.id, { path: "/other" })).json())).toMatchObject({ path: "/other", nextRunAt: made.nextRunAt });
  });

  it("validates a change as it does a new job, and an empty change", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    expect((await update(owner, made.id, { schedule: "nonsense" })).statusCode).toBe(400);
    expect((await update(owner, made.id, { timeZone: "Mars/Olympus" })).statusCode).toBe(400);
    expect((await update(owner, made.id, {})).statusCode).toBe(400);
    expect((await update(owner, "crn_aaaaaaaaaaaaaaaaaaaaaaaaaa", { enabled: false })).statusCode).toBe(404);
  });

  it("deletes a job with its runs", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    await t.db.insert(cronRun).values({ id: "crr_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: owner.organisationId, jobId: made.id, scheduledFor: new Date(), startedAt: new Date(), outcome: "succeeded", trigger: "schedule" });
    const res = await remove(owner, made.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ id: made.id, deleted: true });
    expect(await t.db.select().from(cronJob)).toHaveLength(0);
    expect(await t.db.select().from(cronRun)).toHaveLength(0);
    expect(await actions()).toEqual(["cron.create", "cron.delete"]);
  });

  it("changes nothing on a dry run", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    const u = await update(owner, made.id, { schedule: "0 0 * * *", enabled: false }, { dryRun: true });
    expect(u.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(u.json()).wouldDo[0]!.action).toBe("update cron job");
    const d = await remove(owner, made.id, { dryRun: true });
    expect(d.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(d.json()).wouldDo[0]!.action).toBe("delete cron job");
    const [row] = await t.db.select().from(cronJob);
    expect(row).toMatchObject({ schedule: "*/15 * * * *", enabled: true });
    expect(await actions()).toEqual(["cron.create"]);
  });

  it("does not reach another app's job", async () => {
    const { owner } = await seed();
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    const made = cronJobChangedSchema.parse((await t.call(routes.cronCreate, { as: owner, params: { project: "blog", app: "site" }, body: body as never })).json());
    expect(other.app.id).toBe(made.appId);
    expect((await update(owner, made.id, { enabled: false })).statusCode).toBe(404); // addressed through shop/web
    expect((await remove(owner, made.id)).statusCode).toBe(404);
  });
});

describe("who may", () => {
  it("lets a viewer read and refuses everything else", async () => {
    const { owner, member } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    const viewer = await member("viewer");
    expect((await list(viewer)).statusCode).toBe(200);
    expect((await t.call(routes.cronRuns, { as: viewer, params: { ...params, job: made.id } })).statusCode).toBe(200);
    expect((await create(viewer)).statusCode).toBe(403);
    expect((await update(viewer, made.id, { enabled: false })).statusCode).toBe(403);
    expect((await remove(viewer, made.id)).statusCode).toBe(403);
    expect((await t.call(routes.cronRun, { as: viewer, params: { ...params, job: made.id } })).statusCode).toBe(403);
    expect((await t.call(routes.cronSecretGet, { as: viewer, params })).statusCode).toBe(403);
    expect((await t.call(routes.cronSecretRotate, { as: viewer, params })).statusCode).toBe(403);
  });

  it("lets a developer create, change, run and delete, but not see the secret", async () => {
    const { member } = await seed();
    const dev = await member("developer");
    const made = cronJobChangedSchema.parse((await create(dev)).json());
    expect((await update(dev, made.id, { enabled: false })).statusCode).toBe(200);
    expect((await t.call(routes.cronRun, { as: dev, params: { ...params, job: made.id } })).statusCode).toBe(202);
    expect((await t.call(routes.cronSecretGet, { as: dev, params })).statusCode).toBe(403);
    expect((await t.call(routes.cronSecretRotate, { as: dev, params })).statusCode).toBe(403);
    expect((await remove(dev, made.id)).statusCode).toBe(200);
  });

  it("lets a project admin see and rotate the secret", async () => {
    const { owner, member } = await seed();
    await create(owner);
    const admin = await member("admin");
    expect((await t.call(routes.cronSecretGet, { as: admin, params })).statusCode).toBe(200);
    expect((await t.call(routes.cronSecretRotate, { as: admin, params })).statusCode).toBe(200);
  });

  it("refuses a token without the deploy scope, and one without secrets:read for the secret", async () => {
    const { owner } = await seed();
    await create(owner);
    const noDeploy = await t.tokenFor(owner, { scopes: ["logs:read"] });
    expect((await create(noDeploy)).statusCode).toBe(403);
    expect((await list(noDeploy)).statusCode).toBe(200);
    const deployOnly = await t.tokenFor(owner, { scopes: ["deploy"] });
    expect((await create(deployOnly, { ...body, path: "/t" })).statusCode).toBe(201);
    expect((await t.call(routes.cronSecretGet, { as: deployOnly, params })).statusCode).toBe(403);
    const secrets = await t.tokenFor(owner, { scopes: ["secrets:read"] });
    expect((await t.call(routes.cronSecretGet, { as: secrets, params })).statusCode).toBe(200);
  });

  it("hides the app from someone with no access to the project", async () => {
    const { owner } = await seed();
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await list(stranger)).statusCode).toBe(404);
    expect((await create(stranger)).statusCode).toBe(404);
  });
});

describe("running now and the runs", () => {
  it("records a skipped run when the app has no live version, and lists it newest first", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    const res = await t.call(routes.cronRun, { as: owner, params: { ...params, job: made.id } });
    expect(res.statusCode, res.body).toBe(202);
    const run = cronRunSchema.parse(res.json());
    expect(run).toMatchObject({ jobId: made.id, outcome: "skipped", trigger: "manual", statusCode: null, error: "The app has no live version to call." });
    await t.call(routes.cronRun, { as: owner, params: { ...params, job: made.id } });
    const page = (await t.call(routes.cronRuns, { as: owner, params: { ...params, job: made.id }, query: { limit: 1 } as never })).json();
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const second = (await t.call(routes.cronRuns, { as: owner, params: { ...params, job: made.id }, query: { limit: 1, cursor: page.nextCursor } as never })).json();
    expect(second.items).toHaveLength(1);
    expect(second.items[0].id).toBe(run.id);
    expect(second.nextCursor).toBeNull();
    const shown = cronJobListSchema.parse((await list(owner)).json()).items[0]!;
    expect(shown.lastRun?.id).toBe(page.items[0].id);
    expect(await actions()).toEqual(["cron.create", "cron.run", "cron.run"]);
  });

  it("makes no run on a dry run", async () => {
    const { owner } = await seed();
    const made = cronJobChangedSchema.parse((await create(owner)).json());
    const res = await t.call(routes.cronRun, { as: owner, params: { ...params, job: made.id }, query: { dryRun: true } });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo[0]!.action).toBe("call cron path");
    expect(await t.db.select().from(cronRun)).toHaveLength(0);
  });
});

describe("the secret", () => {
  it("is not found until the app has had a job, then shows the same value until it is rotated", async () => {
    const { owner } = await seed();
    expect((await t.call(routes.cronSecretGet, { as: owner, params })).statusCode).toBe(404);
    await create(owner);
    const a = cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json());
    expect(a.secret).toMatch(/^cron_/);
    expect(a.overriddenByVariable).toBe(false);
    expect(cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json()).secret).toBe(a.secret);
    const rotated = cronSecretSchema.parse((await t.call(routes.cronSecretRotate, { as: owner, params })).json());
    expect(rotated.secret).not.toBe(a.secret);
    expect(rotated.note).toMatch(/next deploy/);
    expect(cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json()).secret).toBe(rotated.secret);
  });

  it("is audited without its value, and a dry-run rotation changes nothing", async () => {
    const { owner } = await seed();
    await create(owner);
    const before = cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json()).secret;
    const dry = await t.call(routes.cronSecretRotate, { as: owner, params, query: { dryRun: true } });
    expect(dry.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(dry.json()).wouldDo[0]!.action).toBe("rotate cron secret");
    expect(cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json()).secret).toBe(before);
    await t.call(routes.cronSecretRotate, { as: owner, params });
    expect(await actions()).toEqual(["cron.create", "cron.secret_reveal", "cron.secret_reveal", "cron.secret_rotate"]);
    for (const e of await t.db.select().from(auditEvent)) expect(JSON.stringify(e.detail)).not.toContain(before);
  });

  it("is never in the list of the app's variables", async () => {
    const { owner } = await seed();
    await create(owner);
    const res = await t.call(routes.envList, { as: owner, params: { ...params, kind: "production" } });
    expect(res.json().items).toEqual([]);
  });
});

describe("what reaches the container", () => {
  it("adds CRON_SECRET to the app's production variables, as a secret, once the app has a job", async () => {
    const { owner, s } = await seed();
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).vars).toEqual([]);
    await create(owner);
    const plain = decrypt((await t.db.select().from(cronSecret).where(eq(cronSecret.appId, s.app.id)))[0]!.secret, t.deps.key);
    const { vars, hash } = await envVarsFor(t.db, t.deps.key, s.app.id, "production");
    expect(vars).toEqual([{ key: "CRON_SECRET", value: plain, secret: true }]);
    // it is in what a deploy stores and starts the container with
    const snap = await snapshotEnv(t.db, t.deps.key, s.app.id, "production");
    expect(varsOfSnapshot(snap.stored, t.deps.key)).toEqual(vars);
    expect(snap.hash).toBe(hash);
    // a rotation changes the set, so cached build layers are not reused with the old value
    await t.call(routes.cronSecretRotate, { as: owner, params });
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "production")).hash).not.toBe(hash);
  });

  it("does not add it to previews", async () => {
    const { owner, s } = await seed();
    await create(owner);
    expect((await envVarsFor(t.db, t.deps.key, s.app.id, "preview")).vars).toEqual([]);
  });

  it("leaves the app's own CRON_SECRET variable in charge", async () => {
    const { owner, s } = await seed();
    await create(owner);
    await t.call(routes.envSet, { as: owner, params: { ...params, kind: "production" }, body: { key: "CRON_SECRET", value: "mine", secret: true } });
    const { vars } = await envVarsFor(t.db, t.deps.key, s.app.id, "production");
    expect(vars).toEqual([{ key: "CRON_SECRET", value: "mine", secret: true }]);
    const shown = cronSecretSchema.parse((await t.call(routes.cronSecretGet, { as: owner, params })).json());
    expect(shown.overriddenByVariable).toBe(true);
    expect(shown.note).toMatch(/own CRON_SECRET/);
    // the user's variable is still the only one the env API lists
    expect((await t.call(routes.envList, { as: owner, params: { ...params, kind: "production" } })).json().items.map((v: { key: string }) => v.key)).toEqual(["CRON_SECRET"]);
  });
});
