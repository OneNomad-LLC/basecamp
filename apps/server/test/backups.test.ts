import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { backupRunSchema, backupSchema, backupSettingsSchema, backupTargetTestSchema } from "@onenomad/schema/entities/backup";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { startBackupScheduler } from "../src/backups/scheduler.ts";
import { BACKUP_JOB_TYPE, pruneBackups, relativePath } from "../src/backups/run.ts";
import { auditEvent, backup, backupSetting, job, projectMember, service } from "../src/db/schema.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// The backup routes, their permissions and settings, retention on real rows and files, and the daily claim with a clock we move (task 6.4). No worker runs and no
// container is made: a backup here is a `running` row and a queued job. The dumps themselves, the restore and the off-server copy are backups.e2e.test.ts.
const t = withTestApp();
beforeEach(() => t.reset());

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const offServer = { endpoint: "https://s3.example.test", region: "eu-1", bucket: "my-backups", accessKeyId: "AKIAEXAMPLE", secretAccessKey: SECRET, prefix: "nomad/one" };

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  const created = await t.call(routes.servicesCreate, { as: owner, params: { project: "shop" }, body: { kind: "postgres", name: "Main", version: "17" } });
  const svc = created.json<{ id: string }>();
  await t.db.update(service).set({ status: "running", updatedAt: new Date(Date.now() - 1000) }).where(eq(service.id, svc.id));
  return { owner, s, member, svcId: svc.id };
}

type Seeded = Awaited<ReturnType<typeof seed>>;
const setup = async (): Promise<Seeded & { stranger: Credentials }> => {
  const x = await seed();
  return { ...x, stranger: await t.signedIn({ organisationId: x.owner.organisationId, isOwner: false }) };
};

/** A finished backup row with its file (and manifest) on disk, `daysAgo` days before `base`. */
async function seedBackup(x: Seeded, over: Partial<typeof backup.$inferInsert> & { daysAgo?: number; base?: Date; file?: boolean } = {}) {
  const id = newId(idPrefixes.backup);
  const kind = over.kind ?? "service";
  const startedAt = over.startedAt ?? new Date((over.base ?? new Date()).getTime() - (over.daysAgo ?? 0) * 86_400_000);
  const local = over.status === "failed" ? null : relativePath(kind, id);
  const [row] = await t.db.insert(backup).values({
    id, organisationId: x.owner.organisationId, kind, target: kind === "platform" ? "platform" : "main", serviceId: kind === "platform" ? null : x.svcId, sourceVersion: "17", trigger: "schedule",
    status: "succeeded", startedAt, finishedAt: startedAt, sizeBytes: 12, localPath: local, createdAt: startedAt, ...over,
  }).returning();
  if (local && over.file !== false) {
    const path = join(t.deps.config.dataDir, local);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "PGDMP-not-really");
    await writeFile(path.replace(/\.dump$/, ".json"), "{}");
  }
  return row!;
}
const exists = (rel: string | null) => (rel ? stat(join(t.deps.config.dataDir, rel)).then(() => true, () => false) : Promise.resolve(false));

describe("who may use backups", () => {
  it("is the owner's alone: a person with no role and a project admin are refused on every backup route, and the owner's token needs the scope", async () => {
    const x = await setup();
    const admin = await x.member("admin");
    const row = await seedBackup(x);
    const attempts = (as: Credentials) => [
      t.call(routes.backupsList, { as }), t.call(routes.backupsRun, { as, body: {} }), t.call(routes.backupsSettingsGet, { as }), t.call(routes.backupsSettingsUpdate, { as, body: { keepDaily: 3 } }),
      t.call(routes.backupsTestTarget, { as }), t.call(routes.backupsGet, { as, params: { backup: row.id } }), t.call(routes.backupsDelete, { as, params: { backup: row.id } }),
    ];
    for (const as of [x.stranger, admin]) {
      for (const res of await Promise.all(attempts(as))) {
        expect(res.statusCode, res.body).toBe(403);
        expect(res.json().detail).toMatchObject({ reason: "owner_only" });
      }
    }
    expect((await t.call(routes.backupsList, { as: x.owner })).statusCode).toBe(200);
    expect(await exists(row.localPath)).toBe(true);

    const deployOnly = await t.tokenFor(x.owner, { scopes: ["deploy"] });
    expect((await t.call(routes.backupsList, { as: deployOnly })).statusCode).toBe(200);
    const noDeploy = await t.tokenFor(x.owner, { scopes: ["logs:read"] });
    expect((await t.call(routes.backupsList, { as: noDeploy })).json().detail).toMatchObject({ scope: "deploy" });
    expect((await t.call(routes.backupsDelete, { as: deployOnly, params: { backup: row.id } })).json().detail).toMatchObject({ scope: "delete" });
    const limited = await t.tokenFor(x.owner, { scopes: ["deploy"], projectIds: [x.s.project.id] });
    expect((await t.call(routes.backupsList, { as: limited })).statusCode).toBe(403);
  });

  it("lets a project admin restore their database, and a developer not", async () => {
    const x = await setup();
    const row = await seedBackup(x);
    await t.call(routes.servicesAttach, { as: x.owner, params: { project: "shop", service: "main" }, body: { app: "web" } }); // a project admin reaches the database once it is connected to the project
    const body = { backup: row.id as `bak_${string}` };
    const restore = (as: Credentials) => t.call(routes.servicesRestore, { as, params: { project: "shop", service: "main" }, body, query: { dryRun: true } });
    expect((await restore(await x.member("admin"))).statusCode).toBe(200);
    expect((await restore(await x.member("developer"))).json().detail).toMatchObject({ reason: "role_too_low", needs: "admin" });
    expect((await restore(x.stranger)).statusCode).toBe(404);
  });
});

describe("settings", () => {
  it("starts with 03:00, 7 daily and 4 weekly and no off-server target", async () => {
    const x = await setup();
    expect(backupSettingsSchema.parse((await t.call(routes.backupsSettingsGet, { as: x.owner })).json())).toEqual({ dailyAt: "03:00", keepDaily: 7, keepWeekly: 4, lastDailyOn: null, offServer: null });
  });

  it("changes the time and retention, and refuses nonsense", async () => {
    const x = await setup();
    const put = (body: Record<string, unknown>) => t.call(routes.backupsSettingsUpdate, { as: x.owner, body: body as never });
    const ok = await put({ dailyAt: "04:30", keepDaily: 10, keepWeekly: 0 });
    expect(backupSettingsSchema.parse(ok.json())).toMatchObject({ dailyAt: "04:30", keepDaily: 10, keepWeekly: 0 });
    for (const bad of [{ dailyAt: "25:00" }, { dailyAt: "3am" }, { keepDaily: 0 }, { keepDaily: 1000 }, { keepWeekly: -1 }, { offServer: { ...offServer, endpoint: "ftp://x" } }]) {
      expect((await put(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await put({ dailyAt: "04:30" })).statusCode).toBe(200);
  });

  it("keeps the S3 secret write-only: encrypted at rest, never in an answer, kept when left out, and not in the audit log", async () => {
    const x = await setup();
    const put = (body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.backupsSettingsUpdate, { as: x.owner, body: body as never, query });
    const noSecret = await put({ offServer: { ...offServer, secretAccessKey: undefined } });
    expect(noSecret.statusCode).toBe(400);
    expect(noSecret.json().detail.issues[0].path).toBe("offServer.secretAccessKey");

    expect(dryRunPlanSchema.parse((await put({ offServer }, { dryRun: true })).json()).dryRun).toBe(true);
    expect((await t.db.select().from(backupSetting))).toHaveLength(0);

    const res = await put({ offServer });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.body).not.toContain(SECRET);
    expect(backupSettingsSchema.parse(res.json()).offServer).toEqual({ endpoint: "https://s3.example.test", region: "eu-1", bucket: "my-backups", accessKeyId: "AKIAEXAMPLE", prefix: "nomad/one", secretSet: true });
    const [row] = await t.db.select().from(backupSetting);
    expect(row!.s3Secret).toMatch(/^v1:/);
    expect(row!.s3Secret).not.toContain(SECRET);

    const again = await put({ offServer: { ...offServer, bucket: "other-bucket", secretAccessKey: undefined } });
    expect(again.statusCode).toBe(200);
    expect((await t.db.select().from(backupSetting))[0]!.s3Secret).toBe(row!.s3Secret);
    expect((await t.call(routes.backupsSettingsGet, { as: x.owner })).body).not.toContain(SECRET);

    const audit = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "backup.settings"));
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    expect(audit[0]!.detail).toMatchObject({ offServer: { bucket: "my-backups", prefix: "nomad/one" }, rotated: true });

    const gone = await put({ offServer: null });
    expect(backupSettingsSchema.parse(gone.json()).offServer).toBeNull();
    expect((await t.db.select().from(backupSetting))[0]!.s3Secret).toBeNull();
  });

  it("says there is no target to test until one is saved, and plans the test", async () => {
    const x = await setup();
    const none = await t.call(routes.backupsTestTarget, { as: x.owner });
    expect(none.statusCode).toBe(409);
    expect(none.json().detail).toMatchObject({ reason: "no_backup_target" });
    await t.call(routes.backupsSettingsUpdate, { as: x.owner, body: { offServer } });
    const plan = dryRunPlanSchema.parse((await t.call(routes.backupsTestTarget, { as: x.owner, query: { dryRun: true } })).json());
    expect(plan.summary).toContain("my-backups");
  });

  it("fails a test against an address nothing answers on, saying so, without a secret in the words", async () => {
    const x = await setup();
    await t.call(routes.backupsSettingsUpdate, { as: x.owner, body: { offServer: { ...offServer, endpoint: "http://127.0.0.1:1" } } });
    const res = await t.call(routes.backupsTestTarget, { as: x.owner });
    expect(res.statusCode).toBe(200);
    const out = backupTargetTestSchema.parse(res.json());
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/ECONNREFUSED|could not be reached/);
    expect(res.body).not.toContain(SECRET);
  });
});

describe("running, listing, reading and deleting", () => {
  it("queues a backup of the platform and of each running Postgres service, and a second ask returns the ones already running", async () => {
    const x = await setup();
    const plan = dryRunPlanSchema.parse((await t.call(routes.backupsRun, { as: x.owner, body: {}, query: { dryRun: true } })).json());
    expect(plan.wouldDo.map((a) => a.target)).toEqual(["platform", "main"]);
    expect(await t.db.select().from(backup)).toHaveLength(0);

    const res = await t.call(routes.backupsRun, { as: x.owner, body: {} });
    expect(res.statusCode, res.body).toBe(202);
    const items = backupRunSchema.parse(res.json()).items;
    expect(items.map((b) => [b.kind, b.target, b.status, b.trigger])).toEqual([["platform", "platform", "running", "manual"], ["service", "main", "running", "manual"]]);
    expect(items[1]!.serviceId).toBe(x.svcId);
    expect((await t.db.select().from(job)).filter((j) => j.type === BACKUP_JOB_TYPE)).toHaveLength(2);

    const again = backupRunSchema.parse((await t.call(routes.backupsRun, { as: x.owner, body: {} })).json()).items;
    expect(again.map((b) => b.id).sort()).toEqual(items.map((b) => b.id).sort());
    expect(await t.db.select().from(backup)).toHaveLength(2);
    expect((await t.db.select().from(auditEvent).where(eq(auditEvent.action, "backup.run"))).length).toBe(2);
  });

  it("backs up one target by name or id, and says 404 for one that does not exist", async () => {
    const x = await setup();
    expect(backupRunSchema.parse((await t.call(routes.backupsRun, { as: x.owner, body: { target: "platform" } })).json()).items.map((b) => b.target)).toEqual(["platform"]);
    expect(backupRunSchema.parse((await t.call(routes.backupsRun, { as: x.owner, body: { target: x.svcId } })).json()).items.map((b) => b.target)).toEqual(["main"]);
    expect((await t.call(routes.backupsRun, { as: x.owner, body: { target: "shop/nothing" } })).statusCode).toBe(404);
  });

  it("lists newest first with filters and pages, and reads one", async () => {
    const x = await setup();
    const a = await seedBackup(x, { daysAgo: 3 });
    const b = await seedBackup(x, { daysAgo: 2, kind: "platform" });
    const c = await seedBackup(x, { daysAgo: 1, status: "failed", error: "boom" });
    const ids = async (query: Record<string, unknown>) => (await t.call(routes.backupsList, { as: x.owner, query: query as never })).json<{ items: { id: string }[] }>().items.map((i) => i.id);
    expect(await ids({})).toEqual([c.id, b.id, a.id]);
    expect(await ids({ kind: "platform" })).toEqual([b.id]);
    expect(await ids({ status: "failed" })).toEqual([c.id]);
    expect(await ids({ service: x.svcId })).toEqual([c.id, a.id]);
    const page = (await t.call(routes.backupsList, { as: x.owner, query: { limit: 2 } })).json<{ items: unknown[]; nextCursor: string }>();
    expect(page.items).toHaveLength(2);
    expect(await ids({ limit: 2, cursor: page.nextCursor })).toEqual([a.id]);
    expect(backupSchema.parse((await t.call(routes.backupsGet, { as: x.owner, params: { backup: c.id } })).json())).toMatchObject({ status: "failed", error: "boom", remote: { status: "none" }, location: null });
    expect((await t.call(routes.backupsGet, { as: x.owner, params: { backup: newId(idPrefixes.backup) } })).statusCode).toBe(404);
  });

  it("deletes a finished backup's file, manifest and row, audited; not one still running", async () => {
    const x = await setup();
    const row = await seedBackup(x);
    const running = await seedBackup(x, { status: "running", file: false });
    const del = (id: string, query: { dryRun?: boolean } = {}) => t.call(routes.backupsDelete, { as: x.owner, params: { backup: id }, query });
    expect((await del(running.id)).json().detail).toMatchObject({ reason: "backup_running" });
    expect(dryRunPlanSchema.parse((await del(row.id, { dryRun: true })).json()).wouldDo.length).toBe(2);
    expect(await exists(row.localPath)).toBe(true);
    const res = await del(row.id);
    expect(res.json()).toEqual({ id: row.id, deleted: true });
    expect(await exists(row.localPath)).toBe(false);
    expect(await exists(row.localPath!.replace(/\.dump$/, ".json"))).toBe(false);
    expect(await t.db.select().from(backup).where(eq(backup.id, row.id))).toHaveLength(0);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "backup.delete"))).toHaveLength(1);
  });
});

describe("restoring one database: what is refused, and the plan", () => {
  const restore = (x: Seeded, id: string, query: { dryRun?: boolean } = { dryRun: true }) => t.call(routes.servicesRestore, { as: x.owner, params: { project: "shop", service: "main" }, body: { backup: id as never }, query });

  it("plans a restore of a good backup, and says what it replaces", async () => {
    const x = await seed();
    const row = await seedBackup(x);
    const res = await restore(x, row.id);
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.summary).toContain("main");
    expect(plan.warnings.join(" ")).toMatch(/one transaction/);
  });

  it("refuses a backup of another database, a failed one, a running one, one whose file is gone, a newer major, and a service that is not running", async () => {
    const x = await seed();
    const refused = async (row: { id: string }, reason: string) => {
      const res = await restore(x, row.id);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().detail).toMatchObject({ reason });
    };
    await refused(await seedBackup(x, { kind: "platform" }), "backup_unusable");
    await refused(await seedBackup(x, { status: "failed", error: "x" }), "backup_unusable");
    await refused(await seedBackup(x, { status: "running", file: false, localPath: null }), "backup_running");
    await refused(await seedBackup(x, { file: false }), "backup_unusable");
    await refused(await seedBackup(x, { sourceVersion: "18" }), "backup_unusable");
    const good = await seedBackup(x);
    await t.db.update(service).set({ status: "failed" }).where(eq(service.id, x.svcId));
    await refused(good, "service_busy");
    expect((await restore(x, newId(idPrefixes.backup))).statusCode).toBe(404);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "service.restore"))).toHaveLength(0);
  });
});

describe("retention", () => {
  it("keeps the newest of the last days and weeks of each target, removes the others' files and rows, and never the newest", async () => {
    const x = await seed();
    const base = new Date("2026-12-04T03:00:00Z");
    await t.db.insert(backupSetting).values({ organisationId: x.owner.organisationId, keepDaily: 3, keepWeekly: 1 });
    const mine: Awaited<ReturnType<typeof seedBackup>>[] = [];
    for (let d = 0; d < 14; d++) mine.push(await seedBackup(x, { base, daysAgo: d }));
    const platform = await seedBackup(x, { kind: "platform", base, daysAgo: 20 }); // another target: one backup, so it is its own newest
    const oldFailed = await seedBackup(x, { status: "failed", base, daysAgo: 10, error: "x" });
    const newFailed = await seedBackup(x, { status: "failed", base, daysAgo: 1, error: "x" });

    await pruneBackups({ ...t.deps, clock: () => base }, mine[0]!);
    const left = new Set((await t.db.select({ id: backup.id }).from(backup)).map((r) => r.id));
    // three newest days (4, 3, 2 Dec), then the newest of the next week left (1 Dec is Tuesday of the week of 30 Nov)
    expect([...left].filter((id) => mine.some((m) => m.id === id)).map((id) => mine.findIndex((m) => m.id === id)).sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    expect(left.has(platform.id)).toBe(true);
    expect(left.has(oldFailed.id)).toBe(false);
    expect(left.has(newFailed.id)).toBe(true);
    expect(await exists(mine[0]!.localPath)).toBe(true);
    expect(await exists(mine[5]!.localPath)).toBe(false);
    expect(await exists(mine[5]!.localPath!.replace(/\.dump$/, ".json"))).toBe(false);
    expect(await exists(platform.localPath)).toBe(true);
  });
});

describe("the daily job", () => {
  const at = (day: number, hh: number, mm = 0) => new Date(2026, 11, day, hh, mm, 0); // server (local) time
  const scheduler = (clock: { now: Date }, holder = "one") => startBackupScheduler({ db: t.db, clock: () => clock.now, holder, manual: true });
  const scheduled = async () => (await t.db.select().from(backup)).filter((b) => b.trigger === "schedule");

  it("runs once at the daily time, never twice that day, across a restart, and catches a missed day up once", async () => {
    await seed();
    const clock = { now: at(10, 2, 59) };
    const first = scheduler(clock);
    await first.tick();
    expect(await scheduled()).toHaveLength(0); // before 03:00

    clock.now = at(10, 3, 0);
    await first.tick();
    expect((await scheduled()).map((b) => b.target).sort()).toEqual(["main", "platform"]);
    expect((await t.db.select().from(job)).filter((j) => j.type === BACKUP_JOB_TYPE)).toHaveLength(2);
    expect((await t.db.select().from(backupSetting))[0]!.lastDay).toBe("2026-12-10");

    // the same day: a tick again, and new processes once the old one's lease has run out (a restart)
    await t.db.update(backup).set({ status: "succeeded" });
    await first.tick();
    clock.now = at(10, 3, 5);
    await scheduler(clock, "after-restart").tick();
    clock.now = at(10, 23, 59);
    await scheduler(clock, "after-another-restart").tick();
    expect(await scheduled()).toHaveLength(2);

    // the server is off for the next three days and starts at 09:00: one catch-up run, not three
    clock.now = at(14, 9, 0);
    const second = scheduler(clock, "later");
    await second.tick();
    await second.tick();
    expect(await scheduled()).toHaveLength(4);
    expect((await t.db.select().from(backupSetting))[0]!.lastDay).toBe("2026-12-14");

    // and the next day waits for its time again
    await t.db.update(backup).set({ status: "succeeded" });
    clock.now = at(15, 1, 0);
    await second.tick();
    expect(await scheduled()).toHaveLength(4);
    clock.now = at(15, 3, 1);
    await second.tick();
    expect(await scheduled()).toHaveLength(6);
  });

  it("follows the time in the settings, and a second process holding no lease does nothing", async () => {
    const x = await seed();
    await t.call(routes.backupsSettingsUpdate, { as: x.owner, body: { dailyAt: "05:15" } });
    const clock = { now: new Date(2026, 11, 10, 5, 14, 50) };
    const a = scheduler(clock, "a");
    await a.tick();
    expect(await scheduled()).toHaveLength(0);
    clock.now = at(10, 5, 15);
    await scheduler(clock, "b").tick(); // "a" took the lease 10 seconds ago and it has not run out
    expect(await scheduled()).toHaveLength(0);
    await a.tick();
    expect(await scheduled()).toHaveLength(2);
  });

  it("ends a backup a stopped server left running", async () => {
    const x = await seed();
    // A day before the scheduler's clock, not before today: measured from today, this row was newer than the clock from 11 Dec 2026 on and was left running.
    const old = await seedBackup(x, { status: "running", file: false, localPath: null, base: at(10, 1, 0), daysAgo: 1 });
    await scheduler({ now: at(10, 1, 0) }).tick();
    const [row] = await t.db.select().from(backup).where(eq(backup.id, old.id));
    expect(row).toMatchObject({ status: "failed", error: "The server stopped before this backup finished." });
  });
});
