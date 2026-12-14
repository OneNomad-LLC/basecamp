import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { channelListSchema, channelSchema, channelTestSchema, deliveryListSchema, smtpStateSchema, smtpTestSchema } from "@onenomad/schema/entities/notification";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { auditEvent, appEvent, notificationChannel, notificationDelivery, notificationSetting, projectMember, smtpSetting } from "../src/db/schema.ts";
import { recoverInterruptedWork } from "../src/deploy/deploy.job.ts";
import { deliverPending, RETRY_AFTER_MS, type NotifyDeps } from "../src/notify/deliver.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { bodyOf, startReceiver, startSmtp } from "./receivers.ts";

// Notification channels, SMTP settings, deliveries and what writes events (task 7.3). The webhook receiver and the SMTP server are local and real;
// the clock is ours, so a retry's wait is a number we add.
const t = withTestApp();
beforeEach(() => t.reset());

const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });
const receiver = async (answers?: number[]) => { const r = await startReceiver(answers); closers.push(r.close); return r; };
const smtpServer = async (...a: Parameters<typeof startSmtp>) => { const s = await startSmtp(...a); closers.push(s.close); return s; };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const TOKEN = "secrettokenvalue";
let now = new Date("2026-12-04T10:00:00.000Z");
let eventCount = 0; // events are sent oldest first: give each its own millisecond
const deps = (): NotifyDeps => ({ db: t.db, key: t.deps.key, clock: () => now, baseUrl: "https://basecamp.example.test/" });
beforeEach(() => { now = new Date("2026-12-04T10:00:00.000Z"); });

async function seed() {
  const owner = await t.signedInOwner();
  await t.db.insert(notificationSetting).values({ organisationId: owner.organisationId, allowPrivateWebhookTargets: true }); // the receivers are on 127.0.0.1
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, member };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const params = { project: "shop" };
const webhook = (url: string, over: Record<string, unknown> = {}) => ({ name: "ops", kind: "webhook" as const, url, ...over });
async function addChannel(x: Seeded, url: string, over: Record<string, unknown> = {}, as: Credentials = x.owner) {
  const res = await t.call(routes.notificationsCreate, { as, params, body: webhook(url, over) as never });
  expect(res.statusCode, res.body).toBe(201);
  return channelSchema.parse(res.json());
}
async function addEvent(x: Seeded, type: string, detail: Record<string, unknown> = {}, over: Partial<typeof appEvent.$inferInsert> = {}) {
  const [row] = await t.db.insert(appEvent).values({ id: newId(idPrefixes.event), organisationId: x.owner.organisationId, projectId: x.s.project.id, appId: x.s.app.id, type, subjectId: "x", detail, createdAt: new Date(now.getTime() + eventCount++), ...over }).returning();
  return row!;
}
const handled = async (id: string) => (await t.db.select().from(appEvent).where(eq(appEvent.id, id)))[0]!.handledAt !== null;
const deliveriesOf = (eventId: string) => t.db.select().from(notificationDelivery).where(eq(notificationDelivery.eventId, eventId));
const failedDeploy = { deploymentId: "dep_x", environment: "production", kind: "wrong_port", step: "health_check", summary: "The app did not answer on port 3000." };

describe("who may manage channels", () => {
  it("is the project's admin for a project's channels, and the owner alone for the server's channels and SMTP", async () => {
    const x = await seed();
    const admin = await x.member("admin");
    const dev = await x.member("developer");
    const viewer = await x.member("viewer");
    const stranger = await t.signedIn({ organisationId: x.owner.organisationId, isOwner: false });
    const ch = await addChannel(x, "https://hooks.example.test/a/b/c", {}, admin);
    for (const [who, expected] of [[dev, 403], [viewer, 403], [stranger, 404]] as const) {
      for (const res of [
        await t.call(routes.notificationsList, { as: who, params }),
        await t.call(routes.notificationsCreate, { as: who, params, body: webhook("https://hooks.example.test/x") as never }),
        await t.call(routes.notificationsUpdate, { as: who, params: { ...params, channel: ch.id }, body: { name: "x" } }),
        await t.call(routes.notificationsDelete, { as: who, params: { ...params, channel: ch.id } }),
        await t.call(routes.notificationsTest, { as: who, params: { ...params, channel: ch.id } }),
        await t.call(routes.notificationsDeliveries, { as: who, params }),
      ]) expect(res.statusCode, res.body).toBe(expected);
    }
    for (const res of [
      await t.call(routes.notificationsServerList, { as: admin }),
      await t.call(routes.notificationsServerCreate, { as: admin, body: webhook("https://hooks.example.test/x") as never }),
      await t.call(routes.notificationsServerDeliveries, { as: admin }),
      await t.call(routes.notificationsSmtpGet, { as: admin }),
      await t.call(routes.notificationsSmtpUpdate, { as: admin, body: { host: "mail.example.test", port: 587, tls: "starttls", from: "a@example.test" } }),
      await t.call(routes.notificationsSmtpDelete, { as: admin }),
      await t.call(routes.notificationsSmtpTest, { as: admin, body: {} }),
    ]) expect(res.statusCode, res.body).toBe(403);
    expect((await t.call(routes.notificationsList, { as: admin, params })).statusCode).toBe(200);
    expect((await t.call(routes.notificationsServerList, { as: x.owner })).statusCode).toBe(200);
  });

  it("needs the deploy scope on a token, and a project admin's token cannot reach the server's channels", async () => {
    const x = await seed();
    const noScope = await t.tokenFor(x.owner, { scopes: ["logs:read"] });
    expect((await t.call(routes.notificationsList, { as: noScope, params })).statusCode).toBe(403);
    const ok = await t.tokenFor(x.owner, { scopes: ["deploy"] });
    expect((await t.call(routes.notificationsList, { as: ok, params })).statusCode).toBe(200);
    const adminUser = await x.member("admin");
    const adminToken = await t.tokenFor(adminUser, { scopes: ["deploy"] });
    expect((await t.call(routes.notificationsServerList, { as: adminToken })).statusCode).toBe(403);
  });
});

describe("channels: create, show masked, change, delete", () => {
  it("shows a webhook's address masked everywhere and keeps it encrypted at rest", async () => {
    const x = await seed();
    const url = `https://hooks.slack.com/services/T000/B000/${TOKEN}`;
    const ch = await addChannel(x, url, { format: "slack" });
    expect(ch).toMatchObject({ name: "ops", kind: "webhook", format: "slack", to: [], projectId: x.s.project.id, events: ["deploy.failed", "app.down", "cron.failed", "backup.failed", "domain.misconfigured", "update.waiting", "disk.high"] });
    expect(ch.url).toBe("https://hooks.slack.com/…alue");
    const listed = await t.call(routes.notificationsList, { as: x.owner, params });
    expect(channelListSchema.parse(listed.json()).items).toHaveLength(1);
    expect(listed.body + JSON.stringify(ch)).not.toContain(TOKEN);
    const [row] = await t.db.select().from(notificationChannel);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    const audits = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "notification.create"));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain(TOKEN);
    expect(JSON.stringify(audits)).not.toContain("hooks.slack.com");
  });

  it("defaults to json and all four events, refuses a bad shape, a duplicate name and email without SMTP", async () => {
    const x = await seed();
    const ch = await addChannel(x, "https://hooks.example.test/a");
    expect(ch.format).toBe("json");
    const bad = (body: unknown) => t.call(routes.notificationsCreate, { as: x.owner, params, body: body as never });
    expect((await bad({ name: "w", kind: "webhook" })).statusCode).toBe(400);
    expect((await bad({ name: "w", kind: "webhook", url: "ftp://x.example.test/a" })).statusCode).toBe(400);
    expect((await bad({ name: "w", kind: "email", url: "https://x.example.test" })).statusCode).toBe(400);
    expect((await bad({ name: "w", kind: "email", to: ["not an address"] })).statusCode).toBe(400);
    const dup = await bad(webhook("https://hooks.example.test/b"));
    expect(dup.statusCode).toBe(409);
    expect(dup.json().detail).toMatchObject({ reason: "channel_name_taken" });
    const noSmtp = await bad({ name: "mail", kind: "email", to: ["a@example.test"] });
    expect(noSmtp.statusCode).toBe(409);
    expect(noSmtp.json().detail).toMatchObject({ reason: "smtp_not_configured" });
  });

  it("changes events, name and address, refuses recipients on a webhook, and deletes with its history", async () => {
    const x = await seed();
    const ch = await addChannel(x, "https://hooks.example.test/a");
    const p = { ...params, channel: "ops" };
    const patched = await t.call(routes.notificationsUpdate, { as: x.owner, params: p, body: { events: ["app.down"], name: "pager", url: `https://hooks.example.test/${TOKEN}` } });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(channelSchema.parse(patched.json())).toMatchObject({ id: ch.id, name: "pager", events: ["app.down"] });
    expect((await t.call(routes.notificationsUpdate, { as: x.owner, params: { ...params, channel: "pager" }, body: { to: ["a@example.test"] } })).statusCode).toBe(400);
    const dry = await t.call(routes.notificationsDelete, { as: x.owner, params: { ...params, channel: ch.id }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(dry.json()).dryRun).toBe(true);
    expect(await t.db.select().from(notificationChannel)).toHaveLength(1);
    const gone = await t.call(routes.notificationsDelete, { as: x.owner, params: { ...params, channel: "pager" } });
    expect(gone.json()).toEqual({ id: ch.id, deleted: true });
    expect(await t.db.select().from(notificationChannel)).toHaveLength(0);
    expect((await t.call(routes.notificationsDelete, { as: x.owner, params: { ...params, channel: "pager" } })).statusCode).toBe(404);
  });

  it("a dry run of create changes nothing", async () => {
    const x = await seed();
    const res = await t.call(routes.notificationsCreate, { as: x.owner, params, body: webhook("https://hooks.example.test/a") as never, query: { dryRun: true } });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo[0]!.action).toBe("add channel");
    expect(await t.db.select().from(notificationChannel)).toHaveLength(0);
  });
});

describe("delivery", () => {
  it.each([
    ["slack", (b: Json) => { expect(b.blocks[0].text.text).toBe("Deploy failed: Web"); expect(JSON.stringify(b.blocks)).toContain("https://basecamp.example.test/projects/shop/apps/web/deployments/dep_x"); expect(b.text).toContain("did not answer on port 3000"); }],
    ["discord", (b: Json) => { expect(b.embeds[0].title).toBe("Deploy failed: Web"); expect(b.embeds[0].url).toBe("https://basecamp.example.test/projects/shop/apps/web/deployments/dep_x"); expect(b.embeds[0].color).toBe(0xe5484d); expect(b.embeds[0].description).toContain("Project / Web"); }],
    ["json", (b: Json) => { expect(b).toMatchObject({ event: "deploy.failed", project: { slug: "shop", name: "Project" }, app: { slug: "web" }, detail: failedDeploy, url: "https://basecamp.example.test/projects/shop/apps/web/deployments/dep_x" }); expect(b.at.startsWith("2026-12-04T10:00:00.")).toBe(true); }],
  ] as const)("sends a deploy failure to a %s webhook once and marks the event handled", async (format, check) => {
    const x = await seed();
    const r = await receiver();
    await addChannel(x, r.url, { format });
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0]).toMatchObject({ method: "POST", path: "/hooks/T000/B000/secrettokenvalue" });
    expect(r.requests[0]!.headers["content-type"]).toBe("application/json");
    check(r.json());
    expect(await handled(e.id)).toBe(true);
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "sent", attempts: 1, lastError: null }]);
    await deliverPending(deps()); // handled events are not sent again
    expect(r.requests).toHaveLength(1);
  });

  it("tells each event in words: cron, backup, down and recovered", async () => {
    const x = await seed();
    const r = await receiver();
    await addChannel(x, r.url);
    await addEvent(x, "cron.failed", { path: "/api/cron", schedule: "*/5 * * * *", outcome: "failed", statusCode: 500, error: null });
    await addEvent(x, "backup.failed", { target: "shop/main", stage: "dump", error: "pg_dump failed", localCopyKept: false });
    await addEvent(x, "app.down", { failures: 3, path: "/" });
    await addEvent(x, "app.recovered", { downMs: 7 * 60_000 });
    await deliverPending(deps());
    expect(r.requests.map((q) => JSON.parse(q.body).title)).toEqual(["Cron failed: /api/cron", "Backup failed: shop/main", "App down: Web", "App recovered: Web"]);
    expect(JSON.parse(r.requests[3]!.body).summary).toContain("after 7 minutes down");
  });

  it("retries a failing receiver after 30 seconds and after 5 minutes, then succeeds", async () => {
    const x = await seed();
    const r = await receiver([500, 503, 200]);
    await addChannel(x, r.url);
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "pending", attempts: 1, lastError: "The receiver answered 500." }]);
    expect(await handled(e.id)).toBe(false);
    now = new Date(now.getTime() + RETRY_AFTER_MS[0] - 1000);
    await deliverPending(deps());
    expect(r.requests).toHaveLength(1); // not yet due
    now = new Date(now.getTime() + 1000);
    await deliverPending(deps());
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "pending", attempts: 2, lastError: "The receiver answered 503." }]);
    now = new Date(now.getTime() + RETRY_AFTER_MS[1]);
    await deliverPending(deps());
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "sent", attempts: 3, lastError: null }]);
    expect(await handled(e.id)).toBe(true);
    expect(r.requests).toHaveLength(3);
  });

  it("gives up after three tries, records why without the address, and handles the event", async () => {
    const x = await seed();
    const r = await receiver([500]);
    const ch = await addChannel(x, r.url);
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    for (let i = 0; i < 3; i++) { await deliverPending(deps()); now = new Date(now.getTime() + RETRY_AFTER_MS[1] + 1000); }
    await deliverPending(deps());
    expect(r.requests).toHaveLength(3);
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "failed", attempts: 3, lastError: "The receiver answered 500." }]);
    expect(await handled(e.id)).toBe(true);
    const list = deliveryListSchema.parse((await t.call(routes.notificationsDeliveries, { as: x.owner, params })).json());
    expect(list.items).toMatchObject([{ channelId: ch.id, channelName: "ops", event: "deploy.failed", status: "failed", attempts: 3 }]);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
  });

  it("says a receiver that is not there could not be reached, without its address", async () => {
    const x = await seed();
    const r = await receiver();
    await addChannel(x, r.url);
    await r.close();
    closers.length = 0;
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    const [d] = await deliveriesOf(e.id);
    expect(d!.lastError).toBe("Could not reach the receiver (ECONNREFUSED).");
    expect(d!.lastError).not.toContain(TOKEN);
  });

  it("stops sending an event that is switched off, whether before or after it was queued", async () => {
    const x = await seed();
    const r = await receiver();
    const ch = await addChannel(x, r.url, { events: ["app.down"] });
    const off = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(r.requests).toHaveLength(0);
    expect(await deliveriesOf(off.id)).toHaveLength(0);
    expect(await handled(off.id)).toBe(true);
    // Queued, then switched off before the send: skipped.
    await t.db.update(notificationChannel).set({ events: ["deploy.failed"] }).where(eq(notificationChannel.id, ch.id));
    const queued = await addEvent(x, "deploy.failed", failedDeploy);
    await t.db.insert(notificationDelivery).values({ id: newId(idPrefixes.notificationDelivery), organisationId: x.owner.organisationId, channelId: ch.id, eventId: queued.id, nextAttemptAt: now });
    await t.call(routes.notificationsUpdate, { as: x.owner, params: { ...params, channel: "ops" }, body: { events: [] } });
    await deliverPending(deps());
    expect(r.requests).toHaveLength(0);
    expect(await deliveriesOf(queued.id)).toMatchObject([{ status: "skipped" }]);
    expect(await handled(queued.id)).toBe(true);
  });

  it("sends a recovery on the same switch as the outage, and a server channel hears every project's events as well as the server's own", async () => {
    const x = await seed();
    const mine = await receiver();
    const server = await receiver();
    const downOnly = await receiver();
    const heard = (r: typeof mine) => r.requests.map((q) => JSON.parse(q.body).event);
    await addChannel(x, mine.url, { events: ["app.down"] });
    const sc = await t.call(routes.notificationsServerCreate, { as: x.owner, body: webhook(server.url, { name: "platform" }) as never });
    expect(sc.statusCode, sc.body).toBe(201);
    expect(channelSchema.parse(sc.json()).projectId).toBeNull();
    // The one setting that covers every app: a server channel with only app.down on. It hears no other event, from a project or the server.
    const one = await t.call(routes.notificationsServerCreate, { as: x.owner, body: webhook(downOnly.url, { name: "sites-down", events: ["app.down"] }) as never });
    expect(one.statusCode, one.body).toBe(201);
    await addEvent(x, "app.recovered", { downMs: 60_000 });
    await addEvent(x, "backup.failed", { target: "platform", stage: "dump", error: "x" }, { projectId: null, appId: null });
    await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(heard(mine)).toEqual(["app.recovered"]); // a project channel never hears the server's own events
    expect(heard(server)).toEqual(["app.recovered", "backup.failed", "deploy.failed"]);
    expect(heard(downOnly)).toEqual(["app.recovered"]);
    const serverList = deliveryListSchema.parse((await t.call(routes.notificationsServerDeliveries, { as: x.owner })).json());
    expect(serverList.items.every((i) => i.status === "sent")).toBe(true);
    expect(serverList.items.map((i) => `${i.channelName} ${i.event}`).sort()).toEqual(["platform app.recovered", "platform backup.failed", "platform deploy.failed", "sites-down app.recovered"]);
  });

  it("answers a channel test from the route, and says why when the receiver fails", async () => {
    const x = await seed();
    const r = await receiver([200, 404]);
    await addChannel(x, r.url, { format: "discord" });
    const p = { ...params, channel: "ops" };
    const ok = channelTestSchema.parse((await t.call(routes.notificationsTest, { as: x.owner, params: p })).json());
    expect(ok).toEqual({ ok: true, error: null });
    expect(r.json().embeds[0].title).toBe("Test message");
    const bad = channelTestSchema.parse((await t.call(routes.notificationsTest, { as: x.owner, params: p })).json());
    expect(bad).toEqual({ ok: false, error: "The receiver answered 404." });
    const dry = await t.call(routes.notificationsTest, { as: x.owner, params: p, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(dry.json()).dryRun).toBe(true);
    expect(r.requests).toHaveLength(2);
  });
});

describe("private webhook targets", () => {
  const setAllow = (x: Seeded, allowPrivateWebhookTargets: boolean) => t.call(routes.notificationsSettingsUpdate, { as: x.owner, body: { allowPrivateWebhookTargets } });

  it("refuses a loopback, private or link-local address at save, until the owner allows it; only the owner may change the switch", async () => {
    const x = await seed();
    const admin = await x.member("admin");
    expect((await setAllow(x, false)).json()).toEqual({ allowPrivateWebhookTargets: false });
    for (const url of ["http://127.0.0.1:9/h", "http://[::1]/h", "http://2130706433/h", "http://169.254.169.254/latest", "http://10.1.2.3/h", "http://[::ffff:7f00:1]/h"]) {
      const res = await t.call(routes.notificationsCreate, { as: admin, params, body: webhook(url) as never });
      expect(res.statusCode, url).toBe(400);
      expect(res.body).toContain("private network");
    }
    expect(await t.db.select().from(notificationChannel)).toHaveLength(0);
    const denied = await t.call(routes.notificationsSettingsUpdate, { as: admin, body: { allowPrivateWebhookTargets: true } });
    expect(denied.statusCode).toBe(403);
    expect((await t.call(routes.notificationsSettingsGet, { as: admin })).statusCode).toBe(403);
    expect((await setAllow(x, true)).json()).toEqual({ allowPrivateWebhookTargets: true });
    expect((await t.call(routes.notificationsSettingsGet, { as: x.owner })).json()).toEqual({ allowPrivateWebhookTargets: true });
    expect((await t.call(routes.notificationsCreate, { as: admin, params, body: webhook("http://127.0.0.1:9/h") as never })).statusCode).toBe(201);
    const audits = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "notification.settings"));
    expect(audits).toHaveLength(2);
  });

  it("refuses the update of an address too, and a send to a private address after the owner turned it off", async () => {
    const x = await seed();
    const r = await receiver();
    await addChannel(x, r.url);
    await setAllow(x, false);
    const upd = await t.call(routes.notificationsUpdate, { as: x.owner, params: { ...params, channel: "ops" }, body: { url: "http://192.168.0.9/h" } });
    expect(upd.statusCode).toBe(400);
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(r.requests).toHaveLength(0);
    const [d] = await deliveriesOf(e.id);
    expect(d).toMatchObject({ status: "pending", attempts: 1 });
    expect(d!.lastError).toContain("private network");
    expect(d!.lastError).not.toContain("127.0.0.1");
    const test = channelTestSchema.parse((await t.call(routes.notificationsTest, { as: x.owner, params: { ...params, channel: "ops" } })).json());
    expect(test.ok).toBe(false);
  });

  it("refuses at send a name that now resolves to a private address", async () => {
    const x = await seed();
    await setAllow(x, false);
    const made = await t.call(routes.notificationsCreate, { as: x.owner, params, body: webhook("https://hooks.example.test/a/b") as never }); // does not resolve: accepted at save
    expect(made.statusCode, made.body).toBe(201);
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending({ ...deps(), lookup: async () => [{ address: "10.0.0.8", family: 4 }] });
    expect((await deliveriesOf(e.id))[0]!.lastError).toContain("private network");
  });
});

describe("email", () => {
  const smtpBody = (port: number) => ({ host: "127.0.0.1", port, tls: "none" as const, username: "mailer", password: "smtp-pass-123", from: "basecamp@example.test" });

  it("saves SMTP settings with the password encrypted and never shown, tests them, and delivers an email channel's messages", async () => {
    const x = await seed();
    const smtp = await smtpServer({ requireAuth: true });
    const saved = await t.call(routes.notificationsSmtpUpdate, { as: x.owner, body: smtpBody(smtp.port) });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(smtpStateSchema.parse(saved.json()).smtp).toEqual({ host: "127.0.0.1", port: smtp.port, tls: "none", username: "mailer", passwordSet: true, from: "basecamp@example.test" });
    const [row] = await t.db.select().from(smtpSetting);
    expect(JSON.stringify(row)).not.toContain("smtp-pass-123");
    expect(JSON.stringify(await t.db.select().from(auditEvent))).not.toContain("smtp-pass-123");
    expect((await t.call(routes.notificationsSmtpGet, { as: x.owner })).body).not.toContain("smtp-pass-123");

    const test = smtpTestSchema.parse((await t.call(routes.notificationsSmtpTest, { as: x.owner, body: { to: "me@example.test" } })).json());
    expect(test).toEqual({ ok: true, to: "me@example.test", error: null });
    expect(smtp.mails[0]).toMatchObject({ from: "basecamp@example.test", to: ["me@example.test"], auth: "mailer:smtp-pass-123" });

    const ch = await t.call(routes.notificationsCreate, { as: x.owner, params, body: { name: "team", kind: "email", to: ["a@example.test", "b@example.test"], events: ["deploy.failed"] } });
    expect(ch.statusCode, ch.body).toBe(201);
    expect(channelSchema.parse(ch.json())).toMatchObject({ kind: "email", to: ["a@example.test", "b@example.test"], url: null, format: null });
    await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    const mail = smtp.mails[1]!;
    expect(mail.to).toEqual(["a@example.test", "b@example.test"]);
    expect(mail.data).toContain("Subject: [Basecamp] Deploy failed: Web");
    expect(bodyOf(mail)).toContain("https://basecamp.example.test/projects/shop/apps/web/deployments/dep_x");
  });

  it("keeps the saved password when it is left out, says why a test fails, and removes the settings", async () => {
    const x = await seed();
    const smtp = await smtpServer({ requireAuth: true, rejectRcpt: "nobody@example.test" });
    await t.call(routes.notificationsSmtpUpdate, { as: x.owner, body: smtpBody(smtp.port) });
    const noPassword = { ...smtpBody(smtp.port), password: undefined };
    await t.call(routes.notificationsSmtpUpdate, { as: x.owner, body: { ...noPassword, from: "other@example.test" } });
    expect(smtpTestSchema.parse((await t.call(routes.notificationsSmtpTest, { as: x.owner, body: {} })).json()).ok).toBe(true);
    expect(smtp.mails[0]).toMatchObject({ auth: "mailer:smtp-pass-123", from: "other@example.test" });
    const refused = smtpTestSchema.parse((await t.call(routes.notificationsSmtpTest, { as: x.owner, body: { to: "nobody@example.test" } })).json());
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("550");
    expect(refused.error).not.toContain("smtp-pass-123");
    expect((await t.call(routes.notificationsSmtpDelete, { as: x.owner })).json()).toEqual({ removed: true });
    expect(smtpStateSchema.parse((await t.call(routes.notificationsSmtpGet, { as: x.owner })).json()).smtp).toBeNull();
    expect((await t.call(routes.notificationsSmtpTest, { as: x.owner, body: {} })).statusCode).toBe(409);
  });

  it("records a delivery as failed with the reason when the owner removed the SMTP settings", async () => {
    const x = await seed();
    const smtp = await smtpServer();
    await t.call(routes.notificationsSmtpUpdate, { as: x.owner, body: { host: "127.0.0.1", port: smtp.port, tls: "none", from: "basecamp@example.test" } });
    await t.call(routes.notificationsCreate, { as: x.owner, params, body: { name: "team", kind: "email", to: ["a@example.test"] } });
    await t.call(routes.notificationsSmtpDelete, { as: x.owner });
    const e = await addEvent(x, "deploy.failed", failedDeploy);
    await deliverPending(deps());
    expect(await deliveriesOf(e.id)).toMatchObject([{ status: "pending", lastError: "Email is not set up: the owner has not saved SMTP settings." }]);
  });
});

describe("what writes the events", () => {
  it("a deployment that ends failed writes deploy.failed with its diagnosis, once", async () => {
    const x = await seed();
    const dep = await seedDeployment(t.db, x.s, x.owner.userId, { status: "building" });
    const adminUrl = "http://127.0.0.1:1";
    await recoverInterruptedWork({ db: t.db, dataDir: t.deps.config.dataDir, caddyAdminUrl: adminUrl, retention: false });
    const events = await t.db.select().from(appEvent).where(and(eq(appEvent.type, "deploy.failed"), eq(appEvent.subjectId, dep.id)));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ projectId: x.s.project.id, appId: x.s.app.id, handledAt: null });
    expect(events[0]!.detail).toMatchObject({ deploymentId: dep.id, environment: "production", kind: expect.any(String), summary: expect.any(String) });
    expect((events[0]!.detail as { summary: string }).summary.length).toBeGreaterThan(10);
    await recoverInterruptedWork({ db: t.db, dataDir: t.deps.config.dataDir, caddyAdminUrl: adminUrl, retention: false }); // already failed: nothing more
    expect(await t.db.select().from(appEvent).where(eq(appEvent.type, "deploy.failed"))).toHaveLength(1);
  });
});
