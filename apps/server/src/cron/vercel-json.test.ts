import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { cronLimits } from "@onenomad/schema/entities/cron";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedOrganisation, seedProject, seedServer, seedUser, withTestDb } from "../../test/db.ts";
import { app, cronJob, cronSecret, environment } from "../db/schema.ts";
import { ensureCronSecret } from "./secret.ts";
import { parseVercelCrons, readVercelCrons, storedVercelCrons, syncVercelCrons } from "./vercel-json.ts";

// The vercel.json reader and the sync that turns its crons into jobs. The build and the deploy job calling them are tested in
// build.job.test.ts and deploy.job.test.ts, against real Docker.

const t = withTestDb();
const now = new Date("2026-12-03T10:00:00.000Z");
const later = new Date("2026-12-04T10:00:00.000Z");
const KEY = randomBytes(32);

describe("parseVercelCrons", () => {
  it("keeps valid entries in order, and says nothing", () => {
    const r = parseVercelCrons(JSON.stringify({ crons: [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b?x=1", schedule: "*/10 * * * *" }] }), now);
    expect(r).toEqual({ crons: [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b?x=1", schedule: "*/10 * * * *" }], warnings: [] });
  });

  it("no crons key, or a file that is not an object, is no crons and no warning", () => {
    expect(parseVercelCrons("{}", now)).toEqual({ crons: [], warnings: [] });
    expect(parseVercelCrons('{"rewrites":[]}', now)).toEqual({ crons: [], warnings: [] });
  });

  it("warns about and skips each bad entry, and keeps the good ones", () => {
    const r = parseVercelCrons(JSON.stringify({
      crons: [
        { path: "/ok", schedule: "0 0 * * *" },
        { path: "no-slash", schedule: "0 0 * * *" },
        { path: "/bad-schedule", schedule: "61 * * * *" },
        { path: "/never", schedule: "0 0 31 2 *" },
        { path: "/missing" },
        "nonsense",
        { path: "/ok", schedule: "0 0 * * *" },
      ],
    }), now);
    expect(r.crons).toEqual([{ path: "/ok", schedule: "0 0 * * *" }]);
    expect(r.warnings).toHaveLength(6);
    expect(r.warnings.join("\n")).toContain("crons[1]");
    expect(r.warnings.join("\n")).toContain("crons[3]");
    expect(r.warnings.join("\n")).toContain("repeats");
  });

  it("a file that is not JSON leaves the jobs alone (crons null), with a warning", () => {
    const r = parseVercelCrons("{ nope", now);
    expect(r.crons).toBeNull();
    expect(r.warnings[0]).toContain("not valid JSON");
    expect(parseVercelCrons('{"crons":"daily"}', now).warnings[0]).toContain("must be a list");
  });

  it("reads the file from a directory, and no file is no crons", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nd-vercel-"));
    try {
      expect(await readVercelCrons(dir, now)).toEqual({ crons: [], warnings: [] });
      await writeFile(join(dir, "vercel.json"), JSON.stringify({ crons: [{ path: "/x", schedule: "@daily" }] }));
      expect((await readVercelCrons(dir, now)).crons).toEqual([{ path: "/x", schedule: "@daily" }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("storedVercelCrons is null for a deployment that kept none", () => {
    expect(storedVercelCrons(null)).toBeNull();
    expect(storedVercelCrons({ port: 3000 })).toBeNull();
    expect(storedVercelCrons({ vercelCrons: [] })).toEqual([]);
  });
});

async function seedApp() {
  const org = await seedOrganisation(t.db);
  const user = await seedUser(t.db, org.id, "x", { isOwner: true });
  const server = await seedServer(t.db, org.id);
  const project = await seedProject(t.db, org.id);
  const appId = newId(idPrefixes.app);
  await t.db.insert(app).values({ id: appId, organisationId: org.id, projectId: project.id, serverId: server.id, name: "A", slug: "a", source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null } });
  await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: org.id, appId, kind: "production" });
  return { appId, organisationId: org.id, actorType: "user" as const, actorUserId: user.id, actorTokenId: null };
}

const jobs = async (appId: string) => (await t.db.select().from(cronJob).where(eq(cronJob.appId, appId))).sort((a, b) => a.path.localeCompare(b.path) || a.source.localeCompare(b.source));
const shape = (rows: Awaited<ReturnType<typeof jobs>>) => rows.map((j) => [j.path, j.schedule, j.source, j.timeZone]);

beforeEach(() => t.reset());

describe("syncVercelCrons", () => {
  it("creates the jobs, in UTC, with the next run worked out, and says so", async () => {
    const a = await seedApp();
    const notes = await syncVercelCrons(t.db, a, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "*/15 * * * *" }], now);
    expect(notes).toEqual(["Cron jobs from vercel.json: 2 added, 0 changed, 0 removed."]);
    const rows = await jobs(a.appId);
    expect(shape(rows)).toEqual([["/api/a", "0 5 * * *", "vercel.json", "UTC"], ["/api/b", "*/15 * * * *", "vercel.json", "UTC"]]);
    expect(rows[0]!.nextRunAt!.toISOString()).toBe("2026-12-04T05:00:00.000Z");
    expect(rows[0]!.enabled).toBe(true);
  });

  it("a new job gets the 300 s ceiling, and a timeout a person set survives a later deploy, even when the schedule changes", async () => {
    const a = await seedApp();
    await syncVercelCrons(t.db, a, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "@daily" }], now);
    expect((await jobs(a.appId)).map((j) => j.timeoutSeconds)).toEqual([cronLimits.timeoutMaxSeconds, cronLimits.timeoutMaxSeconds]);
    await t.db.update(cronJob).set({ timeoutSeconds: 120 }).where(eq(cronJob.appId, a.appId));
    await syncVercelCrons(t.db, a, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "@hourly" }], later);
    expect((await jobs(a.appId)).map((j) => j.timeoutSeconds)).toEqual([120, 120]);
  });

  it("a second deploy with one cron removed and one changed: the changed job keeps its id, the removed one goes, an api job is untouched", async () => {
    const a = await seedApp();
    await syncVercelCrons(t.db, a, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "*/15 * * * *" }, { path: "/api/c", schedule: "@hourly" }], now);
    const apiJob = newId(idPrefixes.cronJob);
    await t.db.insert(cronJob).values({ id: apiJob, organisationId: a.organisationId, appId: a.appId, schedule: "0 5 * * *", timeZone: "Europe/London", path: "/api/a", source: "api", actorType: "user", actorUserId: a.actorUserId });
    const before = await jobs(a.appId);
    const bId = before.find((j) => j.path === "/api/b" && j.source === "vercel.json")!.id;
    const aId = before.find((j) => j.path === "/api/a" && j.source === "vercel.json")!.id;
    // The same path and schedule of a person's own job is not the file's: it is left exactly as it is.
    const apiBefore = before.find((j) => j.id === apiJob)!;

    const notes = await syncVercelCrons(t.db, a, [{ path: "/api/a", schedule: "0 5 * * *" }, { path: "/api/b", schedule: "*/30 * * * *" }], later);
    expect(notes).toEqual(["Cron jobs from vercel.json: 0 added, 1 changed, 1 removed."]);
    const after = await jobs(a.appId);
    expect(shape(after)).toEqual([["/api/a", "0 5 * * *", "api", "Europe/London"], ["/api/a", "0 5 * * *", "vercel.json", "UTC"], ["/api/b", "*/30 * * * *", "vercel.json", "UTC"]]);
    expect(after.find((j) => j.path === "/api/b")!.id).toBe(bId);
    expect(after.find((j) => j.path === "/api/b")!.nextRunAt!.toISOString()).toBe("2026-12-04T10:30:00.000Z");
    expect(after.find((j) => j.id === aId)).toBeTruthy();
    expect(after.find((j) => j.id === apiJob)).toEqual(apiBefore);
  });

  it("keeps a job a person turned off when its entry is unchanged, and removes every vercel.json job when the file lists none", async () => {
    const a = await seedApp();
    await syncVercelCrons(t.db, a, [{ path: "/x", schedule: "@daily" }], now);
    await t.db.update(cronJob).set({ enabled: false, nextRunAt: null }).where(eq(cronJob.appId, a.appId));
    expect(await syncVercelCrons(t.db, a, [{ path: "/x", schedule: "@daily" }], later)).toEqual([]);
    expect((await jobs(a.appId))[0]!.enabled).toBe(false);
    await syncVercelCrons(t.db, a, [], later);
    expect(await jobs(a.appId)).toEqual([]);
  });

  it("never goes past the app's 20 jobs: says which were not made", async () => {
    const a = await seedApp();
    const entries = Array.from({ length: 22 }, (_, i) => ({ path: `/p${i}`, schedule: "@daily" }));
    const notes = await syncVercelCrons(t.db, a, entries, now);
    expect(await jobs(a.appId)).toHaveLength(20);
    expect(notes.filter((n) => n.startsWith("Warning:"))).toHaveLength(2);
  });

  it("ensureCronSecret makes the secret once and leaves an existing one alone", async () => {
    const a = await seedApp();
    await ensureCronSecret(t.db, KEY, { id: a.appId, organisationId: a.organisationId }, now);
    const [first] = await t.db.select().from(cronSecret).where(eq(cronSecret.appId, a.appId));
    await ensureCronSecret(t.db, KEY, { id: a.appId, organisationId: a.organisationId }, later);
    const [second] = await t.db.select().from(cronSecret).where(eq(cronSecret.appId, a.appId));
    expect(second!.secret).toBe(first!.secret);
  });
});
