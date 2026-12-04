import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { environment, hostSample, projectMember, usageHourly, usageSample } from "../src/db/schema.ts";
import { HOUR_MS, minuteOf } from "../src/usage/maths.ts";
import { appSeries, fullHourSince, prune, rollUp } from "../src/usage/store.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type SignedIn } from "./app.ts";

// F25 / task 7.4: what is stored, rolled up, pruned and read back. The sampler that fills it is in usage.sampler.test.ts.

const t = withTestApp();
beforeEach(() => t.reset());

const MIN = 60_000;
const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function world() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  const [preview] = await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: owner.organisationId, appId: s.app.id, kind: "preview", branch: "feat" }).returning();
  return { owner, s, preview: preview! };
}
type W = Awaited<ReturnType<typeof world>>;

/** One container's row for the minute `ago` minutes before `base`. */
const sample = (w: W, deploymentId: string, env: { id: string }, base: Date, ago: number, over: Partial<typeof usageSample.$inferInsert> = {}): typeof usageSample.$inferInsert => ({
  deploymentId, at: new Date(minuteOf(base).getTime() - ago * MIN), appId: w.s.app.id, environmentId: env.id,
  cpu: 10, mem: 100, memLimit: 1000, netRx: 5, netTx: 7, blkR: 1, blkW: 2, disk: 50, ...over,
});

describe("roll-up and pruning", () => {
  it("makes one hourly row per container and hour: averages, the highest cpu and memory, and is the same when run again", async () => {
    const w = await world();
    const hour = new Date(Date.UTC(2026, 5, 1, 10));
    const rows = [0, 1, 2, 3].map((m) => ({ ...sample(w, "dep_a", w.s.env, hour, 0), at: new Date(hour.getTime() + m * MIN), cpu: [10, 20, 30, 80][m]!, mem: [100, 200, 300, 400][m]!, netRx: m * 10 }));
    await t.db.insert(usageSample).values([...rows, { ...sample(w, "dep_a", w.s.env, hour, 0), at: new Date(hour.getTime() + HOUR_MS + MIN), cpu: 5 }]);
    await rollUp(t.db, hour);
    await rollUp(t.db, hour);
    const out = await t.db.select().from(usageHourly).orderBy(usageHourly.hour);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ deploymentId: "dep_a", samples: 4, cpuAvg: 35, cpuMax: 80, memAvg: 250, memMax: 400, memLimit: 1000, netRxAvg: 15, diskAvg: 50 });
    expect(out[0]!.hour.toISOString()).toBe(hour.toISOString());
    expect(out[1]).toMatchObject({ samples: 1, cpuAvg: 5 });
  });

  it("keeps a day of minutes and a week of hours, and what was pruned from the minutes is still in the hours", async () => {
    const w = await world();
    const now = new Date(Date.UTC(2026, 5, 10, 12, 30));
    const old = sample(w, "dep_a", w.s.env, now, 0, { cpu: 40 });
    old.at = new Date(Date.UTC(2026, 5, 9, 9, 15)); // 27 hours ago
    await t.db.insert(usageSample).values([old, sample(w, "dep_a", w.s.env, now, 5)]);
    await rollUp(t.db, new Date(Date.UTC(2026, 5, 9, 9)));
    await t.db.insert(usageHourly).values({ deploymentId: "dep_a", hour: new Date(Date.UTC(2026, 5, 2, 12)), appId: w.s.app.id, environmentId: w.s.env.id, samples: 1, cpuAvg: 1, cpuMax: 1, memAvg: 1, memMax: 1, memLimit: 1, netRxAvg: 0, netTxAvg: 0, blkRAvg: 0, blkWAvg: 0, diskAvg: null }); // 8 days
    await t.db.insert(hostSample).values([
      { at: new Date(now.getTime() - 8 * 24 * HOUR_MS), cpu: 1, memUsed: 1, memTotal: 2, diskFree: 1, diskTotal: 2 },
      { at: new Date(now.getTime() - 2 * HOUR_MS), cpu: 1, memUsed: 1, memTotal: 2, diskFree: 1, diskTotal: 2 },
    ]);
    await prune(t.db, now);
    const minutes = await t.db.select().from(usageSample);
    expect(minutes).toHaveLength(1);
    expect(minutes[0]!.at.toISOString()).toBe(minuteOf(new Date(now.getTime() - 5 * MIN)).toISOString());
    const hours = await t.db.select().from(usageHourly).orderBy(usageHourly.hour);
    expect(hours.map((h) => h.hour.toISOString())).toEqual([new Date(Date.UTC(2026, 5, 9, 9)).toISOString(), new Date(Date.UTC(2026, 5, 10, 12)).toISOString()]); // the 8-day-old one is gone
    expect(hours[0]).toMatchObject({ cpuAvg: 40 });
    expect(await t.db.select().from(hostSample)).toHaveLength(1);
  });

  it("a catch-up roll-up never starts in an hour that has lost its first minutes", () => {
    const now = new Date(Date.UTC(2026, 5, 10, 12, 30));
    expect(now.getTime() - fullHourSince(now).getTime()).toBeLessThan(24 * HOUR_MS);
    expect(fullHourSince(now).getUTCMinutes()).toBe(0);
  });
});

describe("reading a series", () => {
  it("sums the containers of the environment by the minute and ignores the others", async () => {
    const w = await world();
    const now = new Date();
    await t.db.insert(usageSample).values([
      sample(w, "dep_a", w.s.env, now, 2, { cpu: 10, mem: 100, disk: 50 }), sample(w, "dep_b", w.s.env, now, 2, { cpu: 30, mem: 300, disk: null }),
      sample(w, "dep_a", w.s.env, now, 1, { cpu: 20 }), sample(w, "dep_p", w.preview, now, 1, { cpu: 99 }),
      sample(w, "dep_a", w.s.env, now, 90), // outside the hour
    ]);
    const prod = await appSeries(t.db, w.s.app.id, { environmentId: w.s.env.id }, "1h", now);
    expect(prod.resolution).toBe("minute");
    expect(prod.points.map((p) => p.cpuPercent)).toEqual([40, 20]);
    expect(prod.points[0]).toMatchObject({ memoryBytes: 400, memoryLimitBytes: 2000, networkRxBytes: 10, networkTxBytes: 14, blockReadBytes: 2, blockWriteBytes: 4, diskBytes: 50 });
    expect(prod.latest!.cpuPercent).toBe(20);
    expect(prod.peak).toMatchObject({ cpuPercent: 40, memoryBytes: 400, diskBytes: 50 });
    expect((await appSeries(t.db, w.s.app.id, "all", "1h", now)).points.map((p) => p.cpuPercent)).toEqual([40, 119]);
    expect((await appSeries(t.db, w.s.app.id, { environmentId: w.preview.id }, "1h", now)).points).toHaveLength(1);
    expect((await appSeries(t.db, w.s.app.id, { environmentId: w.s.env.id }, "24h", now)).points).toHaveLength(3);
  });

  it("reads a week by the hour, and says nothing for an app with no samples", async () => {
    const w = await world();
    const now = new Date(Date.UTC(2026, 5, 10, 12, 30));
    await t.db.insert(usageSample).values([0, 1, 2].map((m) => ({ ...sample(w, "dep_a", w.s.env, now, 0), at: new Date(Date.UTC(2026, 5, 9, 8, m)), cpu: 10 * (m + 1) })));
    await rollUp(t.db, new Date(Date.UTC(2026, 5, 9, 8)));
    const week = await appSeries(t.db, w.s.app.id, { environmentId: w.s.env.id }, "7d", now);
    expect(week.resolution).toBe("hour");
    expect(week.points).toHaveLength(1);
    expect(week.points[0]).toMatchObject({ time: "2026-06-09T08:00:00.000Z", cpuPercent: 20, cpuPercentMax: 30 });
    expect(week.peak!.cpuPercent).toBe(30);
    const none = await appSeries(t.db, w.s.app.id, { environmentId: w.preview.id }, "7d", now);
    expect(none).toMatchObject({ points: [], latest: null, peak: null });
  });
});

describe("the routes", () => {
  const asMember = async (w: W, role: "viewer" | "developer"): Promise<SignedIn> => {
    const p = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: w.owner.organisationId, projectId: w.s.project.id, userId: p.userId, role });
    return p;
  };
  const params = (w: W) => ({ project: w.s.project.slug, app: w.s.app.slug });

  it("answers production by default, and an environment, or all, when asked", async () => {
    const w = await world();
    const now = new Date();
    await t.db.insert(usageSample).values([sample(w, "dep_a", w.s.env, now, 1, { cpu: 12.5 }), sample(w, "dep_p", w.preview, now, 1, { cpu: 40 })]);
    const get = async (query: Record<string, string>) => json(await t.call(routes.usageApp, { as: w.owner, params: params(w), query: query as never }));
    const dflt = await get({});
    expect(dflt).toMatchObject({ range: "1h", resolution: "minute", environment: w.s.env.id });
    expect(dflt.points).toHaveLength(1);
    expect(dflt.latest).toMatchObject({ cpuPercent: 12.5, memoryLimitBytes: 1000 });
    expect((await get({ environment: "all" })).latest.cpuPercent).toBe(52.5);
    expect((await get({ environment: w.preview.id })).latest.cpuPercent).toBe(40);
    expect((await get({ range: "7d" })).resolution).toBe("hour");
    expect((await t.call(routes.usageApp, { as: w.owner, params: params(w), query: { environment: newId(idPrefixes.environment) } as never })).statusCode).toBe(404);
    expect((await t.call(routes.usageApp, { as: w.owner, params: params(w), query: { range: "30d" } as never })).statusCode).toBe(400);
  });

  it("lets a viewer of the project read, and hides the app from a stranger and from another organisation", async () => {
    const w = await world();
    const viewer = await asMember(w, "viewer");
    expect((await t.call(routes.usageApp, { as: viewer, params: params(w) })).statusCode).toBe(200);
    expect((await t.call(routes.usageProject, { as: viewer, params: { project: w.s.project.slug } })).statusCode).toBe(200);
    const stranger = await t.signedIn({ organisationId: w.owner.organisationId, isOwner: false });
    expect((await t.call(routes.usageApp, { as: stranger, params: params(w) })).statusCode).toBe(404);
    const other = await t.signedInOwner();
    expect((await t.call(routes.usageApp, { as: other, params: params(w) })).statusCode).toBe(404);
    expect((await t.call(routes.usageApp, { params: params(w) })).statusCode).toBe(401);
  });

  it("works for a token, within its projects", async () => {
    const w = await world();
    const tok = await t.tokenFor(w.owner, { scopes: ["logs:read"], projectIds: [w.s.project.id] });
    expect((await t.call(routes.usageApp, { as: tok, params: params(w) })).statusCode).toBe(200);
    const none = await t.tokenFor(w.owner, { projectIds: [newId(idPrefixes.project)] });
    expect((await t.call(routes.usageApp, { as: none, params: params(w) })).statusCode).toBeGreaterThanOrEqual(403);
  });

  it("lists the newest production usage of each app of a project", async () => {
    const w = await world();
    const now = new Date();
    await t.db.insert(usageSample).values([sample(w, "dep_a", w.s.env, now, 3, { cpu: 1 }), sample(w, "dep_a", w.s.env, now, 1, { cpu: 2 }), sample(w, "dep_p", w.preview, now, 0, { cpu: 90 })]);
    const res = json(await t.call(routes.usageProject, { as: w.owner, params: { project: w.s.project.slug } }));
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({ appId: w.s.app.id, appSlug: "web", latest: { cpuPercent: 2 } });
    await t.db.execute(sql`delete from usage_sample`);
    expect(json(await t.call(routes.usageProject, { as: w.owner, params: { project: w.s.project.slug } })).items[0].latest).toBeNull();
  });

  it("gives the host's series to the owner alone", async () => {
    const w = await world();
    const now = new Date();
    await t.db.insert(hostSample).values([
      { at: minuteOf(new Date(now.getTime() - 2 * MIN)), cpu: 10, memUsed: 4e9, memTotal: 8e9, diskFree: 5e10, diskTotal: 1e11 },
      { at: minuteOf(new Date(now.getTime() - MIN)), cpu: 30, memUsed: 5e9, memTotal: 8e9, diskFree: 4e10, diskTotal: 1e11 },
    ]);
    const res = json(await t.call(routes.usageHost, { as: w.owner }));
    expect(res.points).toHaveLength(2);
    expect(res.latest).toMatchObject({ cpuPercent: 30, memoryUsedBytes: 5e9, diskFreeBytes: 4e10 });
    expect(json(await t.call(routes.usageHost, { as: w.owner, query: { range: "7d" } as never }))).toMatchObject({ resolution: "hour" });
    const dev = await asMember(w, "developer");
    expect((await t.call(routes.usageHost, { as: dev })).statusCode).toBe(403);
    expect((await t.call(routes.usageHost, { params: {} })).statusCode).toBe(401);
  });
});
