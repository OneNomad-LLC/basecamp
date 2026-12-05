import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { rolloutListSchema, rolloutSchema, rolloutSettingsSchema } from "@onenomad/schema/entities/rollout";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { app as appTable, auditEvent, deployment, projectMember, rollout } from "../src/db/schema.ts";
import { RolloutManager, type RolloutOps } from "../src/rollout/manager.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Rolling releases (task 10.5), the part that needs no containers: the settings and the routes that move a release, and the manager that moves one by itself
// (the stage waits, the 5xx rule, hold, promote and abort), with the proxy and Docker replaced by a recorder. The real thing is in rollout/rollout.test.ts.
const t = withTestApp();
beforeEach(() => t.reset());

let now = new Date("2026-12-04T10:00:00.000Z");
const minutes = (n: number) => { now = new Date(now.getTime() + n * 60_000); };
const calls: string[] = [];
let syncFails = false;
const ops: RolloutOps = {
  syncRoutes: async (appId) => { calls.push(`sync ${appId}`); if (syncFails) throw new Error("The proxy is down."); },
  retire: async (appId) => { calls.push(`retire ${appId}`); },
};

async function seed(over: { autoAdvance?: boolean; stages?: { percent: number; waitMinutes: number }[] } = {}) {
  now = new Date("2026-12-04T10:00:00.000Z");
  calls.length = 0;
  syncFails = false;
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const old = await seedDeployment(t.db, s, owner.userId, { status: "superseded", index: 0 });
  const next = await seedDeployment(t.db, s, owner.userId, { status: "live", index: 1 });
  const stages = over.stages ?? [{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 10 }];
  const [row] = await t.db.insert(rollout).values({
    id: newId(idPrefixes.rollout), organisationId: owner.organisationId, appId: s.app.id, environmentId: s.env.id, deploymentId: next.id, previousDeploymentId: old.id,
    status: "progressing", stages, autoAdvance: over.autoAdvance ?? true, stageStartedAt: now,
  }).returning();
  const manager = new RolloutManager({ db: t.db, clock: () => now, ops, manual: true, retireGraceMs: 0 });
  t.deps.rollouts = manager;
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  const params = { project: "shop", app: "web", rollout: row!.id as `rol_${string}` };
  const status = async () => (await t.db.select().from(rollout).where(eq(rollout.id, row!.id)))[0]!;
  const dep = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
  return { owner, s, old, next, row: row!, manager, member, params, status, dep };
}
type Seeded = Awaited<ReturnType<typeof seed>>;
const act = (x: Seeded, route: typeof routes.rolloutsHold | typeof routes.rolloutsResume | typeof routes.rolloutsAbort, over: { dryRun?: boolean } = {}) =>
  t.call(route, { as: x.owner, params: x.params, query: over.dryRun ? { dryRun: true } : undefined });

describe("the settings", () => {
  it("start off, with two stages, and are changed by a project admin; nothing else about the app moves", async () => {
    const x = await seed();
    const first = await t.call(routes.rolloutsSettingsGet, { as: x.owner, params: x.params });
    expect(rolloutSettingsSchema.parse(first.json())).toEqual({ enabled: false, autoAdvance: true, stages: [{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 5 }] });
    const res = await t.call(routes.rolloutsSettingsUpdate, { as: x.owner, params: x.params, body: { enabled: true, stages: [{ percent: 5, waitMinutes: 2 }, { percent: 25, waitMinutes: 10 }, { percent: 75, waitMinutes: 0 }] } });
    expect(res.statusCode, res.body).toBe(200);
    expect(rolloutSettingsSchema.parse(res.json())).toMatchObject({ enabled: true, autoAdvance: true, stages: [{ percent: 5 }, { percent: 25 }, { percent: 75 }] });
    const [a] = await t.db.select().from(appTable).where(eq(appTable.id, x.s.app.id));
    expect(a).toMatchObject({ rolloutEnabled: true, rolloutAutoAdvance: true, port: 3000 });
    expect((await t.db.select().from(auditEvent)).some((e) => e.action === "rollout.settings")).toBe(true);
    // a later change leaves what it does not name
    const off = await t.call(routes.rolloutsSettingsUpdate, { as: x.owner, params: x.params, body: { autoAdvance: false } });
    expect(off.json()).toMatchObject({ enabled: true, autoAdvance: false, stages: [{ percent: 5 }, { percent: 25 }, { percent: 75 }] });
  });

  it("refuses stages that do not grow, a share of 0 or 100, more than ten stages, and an unknown field; a dry run changes nothing", async () => {
    const x = await seed();
    const bad = async (body: unknown) => (await t.call(routes.rolloutsSettingsUpdate, { as: x.owner, params: x.params, body: body as never })).statusCode;
    expect(await bad({ stages: [{ percent: 50, waitMinutes: 1 }, { percent: 50, waitMinutes: 1 }] })).toBe(400);
    expect(await bad({ stages: [{ percent: 0, waitMinutes: 1 }] })).toBe(400);
    expect(await bad({ stages: [{ percent: 100, waitMinutes: 1 }] })).toBe(400);
    expect(await bad({ stages: [] })).toBe(400);
    expect(await bad({ stages: Array.from({ length: 11 }, (_, i) => ({ percent: i + 1, waitMinutes: 1 })) })).toBe(400);
    expect(await bad({ nope: true })).toBe(400);
    const plan = await t.call(routes.rolloutsSettingsUpdate, { as: x.owner, params: x.params, body: { enabled: true }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(plan.json()).wouldDo).toHaveLength(1);
    expect((await t.db.select().from(appTable).where(eq(appTable.id, x.s.app.id)))[0]!.rolloutEnabled).toBe(false);
  });

  it("a viewer reads them, a developer cannot change them, an admin can", async () => {
    const x = await seed();
    const viewer = await x.member("viewer");
    const dev = await x.member("developer");
    const admin = await x.member("admin");
    expect((await t.call(routes.rolloutsSettingsGet, { as: viewer, params: x.params })).statusCode).toBe(200);
    expect((await t.call(routes.rolloutsList, { as: viewer, params: x.params })).statusCode).toBe(200);
    expect((await t.call(routes.rolloutsSettingsUpdate, { as: dev, params: x.params, body: { enabled: true } })).statusCode).toBe(403);
    expect((await t.call(routes.rolloutsHold, { as: dev, params: x.params })).statusCode).toBe(403);
    expect((await t.call(routes.rolloutsSettingsUpdate, { as: admin, params: x.params, body: { enabled: true } })).statusCode).toBe(200);
  });
});

describe("the routes that move a release", () => {
  it("lists releases with where they stand", async () => {
    const x = await seed();
    const res = await t.call(routes.rolloutsList, { as: x.owner, params: x.params });
    const [r] = rolloutListSchema.parse(res.json()).items;
    expect(r).toMatchObject({ id: x.row.id, status: "progressing", deploymentId: x.next.id, previousDeploymentId: x.old.id, stageIndex: 0, percent: 10, requests: 0, errors: 0, errorRate: null, reason: null, finishedAt: null });
    expect(r!.nextAdvanceAt).toBe(new Date(now.getTime() + 5 * 60_000).toISOString());
  });

  it("holds and resumes: a held release shows no next advance, holding twice is a conflict, and a dry run changes nothing", async () => {
    const x = await seed();
    const plan = await act(x, routes.rolloutsHold, { dryRun: true });
    expect(dryRunPlanSchema.parse(plan.json()).dryRun).toBe(true);
    expect((await x.status()).status).toBe("progressing");
    const held = rolloutSchema.parse((await act(x, routes.rolloutsHold)).json());
    expect(held).toMatchObject({ status: "held", nextAdvanceAt: null, percent: 10 });
    const again = await act(x, routes.rolloutsHold);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "conflict", detail: { reason: "rollout_held" } });
    minutes(30);
    await x.manager.tick();
    expect((await x.status()).stageIndex).toBe(0); // held: it does not advance by itself
    const resumed = rolloutSchema.parse((await act(x, routes.rolloutsResume)).json());
    expect(resumed.status).toBe("progressing");
    expect(new Date(resumed.stageStartedAt).getTime()).toBeGreaterThan(now.getTime() - 60_000); // the wait starts again
    const notHeld = await act(x, routes.rolloutsResume);
    expect(notHeld.json()).toMatchObject({ detail: { reason: "rollout_not_held" } });
    expect((await t.db.select().from(auditEvent)).map((e) => e.action)).toEqual(expect.arrayContaining(["rollout.hold", "rollout.resume"]));
  });

  it("promotes to the next stage, then past the last: everyone on the new version, the proxy set right and the old version stopped", async () => {
    const x = await seed();
    const step = rolloutSchema.parse((await t.call(routes.rolloutsPromote, { as: x.owner, params: x.params, body: {} })).json());
    expect(step).toMatchObject({ status: "progressing", stageIndex: 1, percent: 50, requests: 0 });
    expect(calls).toEqual([`sync ${x.s.app.id}`]);
    const done = rolloutSchema.parse((await t.call(routes.rolloutsPromote, { as: x.owner, params: x.params, body: {} })).json());
    expect(done).toMatchObject({ status: "completed", percent: 100, nextAdvanceAt: null });
    expect(done.finishedAt).not.toBeNull();
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toEqual([`sync ${x.s.app.id}`, `sync ${x.s.app.id}`, `retire ${x.s.app.id}`]);
    expect((await x.dep(x.next.id)).status).toBe("live");
    expect((await t.call(routes.rolloutsPromote, { as: x.owner, params: x.params, body: {} })).statusCode).toBe(409);
  });

  it("promotes with complete straight to everyone", async () => {
    const x = await seed();
    const done = rolloutSchema.parse((await t.call(routes.rolloutsPromote, { as: x.owner, params: x.params, body: { complete: true } })).json());
    expect(done).toMatchObject({ status: "completed", percent: 100 });
  });

  it("aborts: the old version is live again, the new one is superseded, the proxy follows and the new version stops", async () => {
    const x = await seed();
    const plan = await act(x, routes.rolloutsAbort, { dryRun: true });
    expect(plan.statusCode).toBe(200);
    expect((await x.dep(x.old.id)).status).toBe("superseded");
    const res = rolloutSchema.parse((await act(x, routes.rolloutsAbort)).json());
    expect(res).toMatchObject({ status: "aborted", percent: 0, reason: expect.stringContaining("old version") });
    expect((await x.dep(x.old.id)).status).toBe("live");
    expect((await x.dep(x.next.id)).status).toBe("superseded");
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toEqual([`sync ${x.s.app.id}`, `retire ${x.s.app.id}`]);
    const over = await act(x, routes.rolloutsAbort);
    expect(over.statusCode).toBe(409);
    expect(over.json()).toMatchObject({ detail: { reason: "rollout_over" } });
    expect((await act(x, routes.rolloutsAbort, { dryRun: true })).statusCode).toBe(409);
  });

  it("does not find a release of another app", async () => {
    const x = await seed();
    const other = await seedDeployable(t.db, x.owner.organisationId, { projectSlug: "other", appSlug: "api" });
    const res = await t.call(routes.rolloutsHold, { as: x.owner, params: { project: "other", app: "api", rollout: x.row.id as `rol_${string}` } });
    expect(res.statusCode).toBe(404);
    expect(other.app.id).not.toBe(x.s.app.id);
  });
});

describe("a release that moves by itself", () => {
  it("advances after each stage's wait, completes after the last, and nothing happens before", async () => {
    const x = await seed();
    minutes(4);
    await x.manager.tick();
    expect((await x.status()).stageIndex).toBe(0);
    minutes(1);
    await x.manager.tick();
    expect(await x.status()).toMatchObject({ status: "progressing", stageIndex: 1 });
    minutes(9);
    await x.manager.tick();
    expect((await x.status()).status).toBe("progressing");
    minutes(1);
    await x.manager.tick();
    expect(await x.status()).toMatchObject({ status: "completed" });
    expect(calls.filter((c) => c.startsWith("sync"))).toHaveLength(2);
  });

  it("with auto-advance off, waits at its first stage however long it takes, until promoted", async () => {
    const x = await seed({ autoAdvance: false });
    minutes(600);
    await x.manager.tick();
    expect(await x.status()).toMatchObject({ status: "progressing", stageIndex: 0 });
    expect(rolloutSchema.parse((await t.call(routes.rolloutsList, { as: x.owner, params: x.params })).json().items[0]).nextAdvanceAt).toBeNull();
    await t.call(routes.rolloutsPromote, { as: x.owner, params: x.params, body: {} });
    expect((await x.status()).stageIndex).toBe(1);
  });

  it("rolls back when the new version's 5xx rate is over 5% in at least 20 requests: the old version is live again and the proxy follows", async () => {
    const x = await seed();
    for (let i = 0; i < 17; i++) x.manager.observe(x.next.id, 200);
    for (let i = 0; i < 3; i++) x.manager.observe(x.next.id, 502);
    x.manager.observe(x.old.id, 500); // only the new version's answers count
    x.manager.observe(undefined, 500);
    await x.manager.tick();
    const r = await x.status();
    expect(r).toMatchObject({ status: "rolled_back", requests: 20, errors: 3 });
    expect(r.reason).toContain("3 of 20");
    expect((await x.dep(x.old.id)).status).toBe("live");
    expect((await x.dep(x.next.id)).status).toBe("superseded");
    await new Promise((r2) => setTimeout(r2, 30));
    expect(calls).toEqual([`sync ${x.s.app.id}`, `retire ${x.s.app.id}`]);
  });

  it("keeps going when errors are at the limit or too few to judge, and counts a held release too", async () => {
    const x = await seed();
    for (let i = 0; i < 19; i++) x.manager.observe(x.next.id, 200);
    x.manager.observe(x.next.id, 500); // 1 of 20: exactly 5%
    await x.manager.tick();
    expect(await x.status()).toMatchObject({ status: "progressing", requests: 20, errors: 1 });
    await x.manager.hold(x.s.app.id, x.row.id);
    for (let i = 0; i < 5; i++) x.manager.observe(x.next.id, 503); // 6 of 25 while held
    await x.manager.tick();
    expect((await x.status()).status).toBe("rolled_back");
  });

  it("counts restart with a new stage: the counts of the last stage do not carry over", async () => {
    const x = await seed();
    for (let i = 0; i < 10; i++) x.manager.observe(x.next.id, 200);
    await x.manager.tick();
    minutes(5);
    await x.manager.tick();
    expect(await x.status()).toMatchObject({ stageIndex: 1, requests: 0, errors: 0 });
  });

  it("a proxy that is down when a stage moves is set right on a later tick, and the stage is not moved twice", async () => {
    const x = await seed();
    syncFails = true;
    minutes(5);
    await x.manager.tick(); // the stage moved in the database; the proxy did not follow
    expect((await x.status()).stageIndex).toBe(1);
    syncFails = false;
    calls.length = 0;
    await x.manager.tick();
    expect(calls).toEqual([`sync ${x.s.app.id}`]);
    expect((await x.status()).stageIndex).toBe(1);
  });

  it("a restart carries on from the database: a new manager sets the proxy right for a running release, and the counts and clock are the stored ones", async () => {
    const x = await seed();
    await t.db.update(rollout).set({ requests: 7, stageStartedAt: new Date(now.getTime() - 4 * 60_000) }).where(eq(rollout.id, x.row.id));
    const again = new RolloutManager({ db: t.db, clock: () => now, ops, manual: true });
    calls.length = 0;
    await again.start();
    expect(calls).toEqual([`sync ${x.s.app.id}`]);
    minutes(1);
    await again.tick();
    expect((await x.status()).stageIndex).toBe(1);
  });
});
