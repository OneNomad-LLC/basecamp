import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import { notificationEvents, notificationLimits, type Channel, type Delivery, type SmtpSettings } from "@onenomad/schema/entities/notification";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { appEvent, notificationChannel, notificationDelivery, notificationSetting, smtpSetting, user } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProject, type ProjectRow } from "../projects/lookup.ts";
import { allowsPrivateTargets, loadSmtp, readConfig, sendToChannel, type ChannelRow } from "../notify/deliver.ts";
import { PRIVATE_TARGET_MESSAGE, resolveTarget } from "../notify/target.ts";
import { maskUrl, type EventView } from "../notify/message.ts";
import { sendMail } from "../notify/smtp.ts";
import type { AnyRoute } from "@onenomad/schema/routes/registry";

// Notification channels, the owner's SMTP settings and the delivery history (task 7.3, F24). A project's admins manage the project's channels (the routes
// carry a project); the owner manages the server's channels and the SMTP settings (no project). Both kinds of channel are the same rows and the same code:
// `proj` is null for the server's. The delivery job and the messages are in src/notify/.

type C = Pick<Ctx<AnyRoute>, "deps" | "dryRun" | "ip" | "plan">;
const iso = (d: Date): string => d.toISOString();

function toChannel(row: ChannelRow, key: Buffer): Channel {
  let url: string | null = null;
  let to: string[] = [];
  try {
    const cfg = readConfig(row, key);
    url = row.kind === "webhook" && cfg.url ? maskUrl(cfg.url) : null;
    to = cfg.to ?? [];
  } catch {
    // Unreadable settings (the install key was replaced): show the channel without them rather than fail the list.
  }
  return { id: row.id as Channel["id"], projectId: row.projectId as Channel["projectId"], name: row.name, kind: row.kind, format: row.format, url, to, events: row.events, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) };
}

/** Save-time check of a webhook address: refused when it is on a private network and the owner has not allowed that. A name that does not resolve is accepted (it may later). */
async function refusePrivate(db: Db, organisationId: string, url: string): Promise<void> {
  const r = await resolveTarget(url, await allowsPrivateTargets(db, organisationId));
  if (!r.ok && r.refused === "private") {
    throw validationFailed([{ in: "body", path: "url", message: PRIVATE_TARGET_MESSAGE }]);
  }
}

const notFound = () => new ApiException(apiError("not_found"));
const conflict = (reason: ConflictReason, message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));

const inScope = (organisationId: string, proj: ProjectRow | null) => and(eq(notificationChannel.organisationId, organisationId), proj ? eq(notificationChannel.projectId, proj.id) : isNull(notificationChannel.projectId));

async function findChannel(db: Db, organisationId: string, proj: ProjectRow | null, ref: string): Promise<ChannelRow> {
  const [row] = await db.select().from(notificationChannel).where(and(inScope(organisationId, proj), or(eq(notificationChannel.id, ref), eq(notificationChannel.name, ref))));
  if (!row) throw notFound();
  return row;
}

/** The project a route names (authorised as its admin), or null for a server route (the owner's, decided by the shell or here for a route with a channel in its path). */
async function scopeOf(ctx: Ctx<AnyRoute>): Promise<{ principal: Principal; proj: ProjectRow | null }> {
  const ref = (ctx.params as { project?: string }).project;
  if (ref === undefined) {
    const principal = Object.keys(ctx.params).length > 0 ? await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null }) : ctx.principal!;
    return { principal, proj: null };
  }
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ref);
  return { principal: await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id }), proj };
}

const auditTarget = (row: { id: string }) => ({ type: "notification_channel", id: row.id });
/** What the audit trail says about a channel: never the address or the recipients' addresses. */
const channelDetail = (c: { name: string; kind: string; format: string | null; events: string[] }, extra: Record<string, unknown> = {}) => ({ name: c.name, kind: c.kind, format: c.format, events: c.events, ...extra });

export default (handle: Registrar) => {
  const list = async (ctx: C, principal: Principal, proj: ProjectRow | null) => {
    const rows = await ctx.deps.db.select().from(notificationChannel).where(inScope(principal.organisationId, proj)).orderBy(notificationChannel.createdAt, notificationChannel.id);
    return { items: rows.map((r) => toChannel(r, ctx.deps.key)) };
  };

  async function create(ctx: C & { body: { name: string; kind: "webhook" | "email"; url?: string | undefined; format?: "slack" | "discord" | "json" | undefined; to?: string[] | undefined; events?: string[] | undefined } }, principal: Principal, proj: ProjectRow | null) {
    const { db, key } = ctx.deps;
    const { name, kind, url, to } = ctx.body;
    const events = ctx.body.events ?? [...notificationEvents];
    const format = kind === "webhook" ? (ctx.body.format ?? "json") : null;
    if ((await db.select({ n: sql<number>`count(*)::int` }).from(notificationChannel).where(inScope(principal.organisationId, proj)))[0]!.n >= notificationLimits.maxChannelsPerScope) {
      throw conflict("channel_limit", `There are already ${notificationLimits.maxChannelsPerScope} channels.`, "Delete one you do not use.");
    }
    if ((await db.select({ id: notificationChannel.id }).from(notificationChannel).where(and(inScope(principal.organisationId, proj), eq(notificationChannel.name, name)))).length > 0) {
      throw conflict("channel_name_taken", `A channel named ${name} already exists.`, "Pick another name, or change the existing channel.");
    }
    if (kind === "webhook") await refusePrivate(db, principal.organisationId, url!);
    if (kind === "email" && !(await loadSmtp(db, key, principal.organisationId))) {
      throw conflict("smtp_not_configured", "Email needs SMTP settings, and the owner has not saved any.", "Ask the owner to set them up (Settings in the dashboard, or `camp notify smtp`), or use a webhook.");
    }
    const detail = channelDetail({ name, kind, format, events }, { recipients: to?.length });
    if (ctx.dryRun) return ctx.plan({ summary: `Would add the ${kind} channel ${name}${proj ? ` to ${proj.slug}` : " to the server"}, for ${events.length ? events.join(", ") : "no events"}.`, wouldDo: [{ action: "add channel", target: name, detail: JSON.parse(JSON.stringify(detail)) as Record<string, never> }], warnings: [] });
    const row = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(notificationChannel).values({
        id: newId(idPrefixes.notificationTarget), organisationId: principal.organisationId, projectId: proj?.id ?? null, name, kind, format,
        config: encrypt(JSON.stringify(kind === "webhook" ? { url } : { to }), key), events,
      }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsCreate!, target: auditTarget(saved!), organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail });
      return saved!;
    });
    return toChannel(row, key);
  }

  async function update(ctx: C & { body: { name?: string | undefined; url?: string | undefined; format?: "slack" | "discord" | "json" | undefined; to?: string[] | undefined; events?: string[] | undefined } }, principal: Principal, proj: ProjectRow | null, ref: string) {
    const { db, key } = ctx.deps;
    const row = await findChannel(db, principal.organisationId, proj, ref);
    const b = ctx.body;
    const wrong = row.kind === "email" ? (b.url !== undefined ? "url" : b.format !== undefined ? "format" : null) : b.to !== undefined ? "to" : null;
    if (wrong) throw validationFailed([{ in: "body", path: wrong, message: row.kind === "email" ? "An email channel has no address or format." : "A webhook has no recipients." }]);
    if (b.name !== undefined && b.name !== row.name && (await db.select({ id: notificationChannel.id }).from(notificationChannel).where(and(inScope(principal.organisationId, proj), eq(notificationChannel.name, b.name)))).length > 0) {
      throw conflict("channel_name_taken", `A channel named ${b.name} already exists.`, "Pick another name.");
    }
    if (b.url !== undefined) await refusePrivate(db, principal.organisationId, b.url);
    const cfg = readConfig(row, key);
    const next = { name: b.name ?? row.name, format: b.format ?? row.format, events: b.events ?? row.events, config: encrypt(JSON.stringify(row.kind === "webhook" ? { url: b.url ?? cfg.url } : { to: b.to ?? cfg.to }), key) };
    const detail = channelDetail({ ...next, kind: row.kind }, { addressChanged: b.url !== undefined || b.to !== undefined });
    if (ctx.dryRun) return ctx.plan({ summary: `Would change the channel ${row.name}.`, wouldDo: [{ action: "change channel", target: row.name, detail: JSON.parse(JSON.stringify(detail)) as Record<string, never> }], warnings: [] });
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.update(notificationChannel).set({ ...next, updatedAt: ctx.deps.clock() }).where(eq(notificationChannel.id, row.id)).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsUpdate!, target: auditTarget(row), organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail });
      return r!;
    });
    return toChannel(saved, key);
  }

  async function remove(ctx: C, principal: Principal, proj: ProjectRow | null, ref: string) {
    const { db } = ctx.deps;
    const row = await findChannel(db, principal.organisationId, proj, ref);
    if (ctx.dryRun) return ctx.plan({ summary: `Would delete the channel ${row.name} and its delivery history.`, wouldDo: [{ action: "delete channel", target: row.name }], warnings: [] });
    await db.transaction(async (tx) => {
      await tx.delete(notificationChannel).where(eq(notificationChannel.id, row.id));
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsDelete!, target: auditTarget(row), organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail: channelDetail(row) });
    });
    return { id: row.id as Channel["id"], deleted: true as const };
  }

  async function test(ctx: C, principal: Principal, proj: ProjectRow | null, ref: string) {
    const { db, key, clock, config } = ctx.deps;
    const row = await findChannel(db, principal.organisationId, proj, ref);
    if (ctx.dryRun) return ctx.plan({ summary: `Would send a test message to the channel ${row.name}.`, wouldDo: [{ action: "send test message", target: row.name }], warnings: [] });
    const view: EventView = { id: "test", type: "test", at: clock(), project: proj && { slug: proj.slug, name: proj.name }, app: null, detail: {}, baseUrl: config.publicBaseUrl.replace(/\/+$/, "") };
    const error = await sendToChannel({ db, key, clock, baseUrl: config.publicBaseUrl }, row, view, row.kind === "email" ? await loadSmtp(db, key, principal.organisationId) : null);
    await recordAudit(db, { by: principal, action: routeAuditAction.notificationsTest!, target: auditTarget(row), organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail: { name: row.name, ok: error === null } });
    return { ok: error === null, error };
  }

  async function deliveries(ctx: C, principal: Principal, proj: ProjectRow | null) {
    const rows = await ctx.deps.db.select({ d: notificationDelivery, channelName: notificationChannel.name, type: appEvent.type }).from(notificationDelivery)
      .innerJoin(notificationChannel, eq(notificationChannel.id, notificationDelivery.channelId)).innerJoin(appEvent, eq(appEvent.id, notificationDelivery.eventId))
      .where(inScope(principal.organisationId, proj)).orderBy(desc(notificationDelivery.createdAt), desc(notificationDelivery.id)).limit(50);
    return {
      items: rows.map((r): Delivery => ({
        id: r.d.id as Delivery["id"], channelId: r.d.channelId as Delivery["channelId"], channelName: r.channelName, eventId: r.d.eventId as Delivery["eventId"], event: r.type, status: r.d.status,
        attempts: r.d.attempts, lastError: r.d.lastError, createdAt: iso(r.d.createdAt), sentAt: r.d.sentAt ? iso(r.d.sentAt) : null,
      })),
    };
  }

  // ---- A project's channels
  handle(routes.notificationsList, async (ctx) => { const s = await scopeOf(ctx); return list(ctx, s.principal, s.proj); });
  handle(routes.notificationsCreate, async (ctx) => { const s = await scopeOf(ctx); return create(ctx, s.principal, s.proj); });
  handle(routes.notificationsUpdate, async (ctx) => { const s = await scopeOf(ctx); return update(ctx, s.principal, s.proj, ctx.params.channel); });
  handle(routes.notificationsDelete, async (ctx) => { const s = await scopeOf(ctx); return remove(ctx, s.principal, s.proj, ctx.params.channel); });
  handle(routes.notificationsTest, async (ctx) => { const s = await scopeOf(ctx); return test(ctx, s.principal, s.proj, ctx.params.channel); });
  handle(routes.notificationsDeliveries, async (ctx) => { const s = await scopeOf(ctx); return deliveries(ctx, s.principal, s.proj); });

  // ---- The server's channels (the owner's)
  handle(routes.notificationsServerList, (ctx) => list(ctx, ctx.principal!, null));
  handle(routes.notificationsServerCreate, (ctx) => create(ctx, ctx.principal!, null));
  handle(routes.notificationsServerUpdate, async (ctx) => { const s = await scopeOf(ctx); return update(ctx, s.principal, null, ctx.params.channel); });
  handle(routes.notificationsServerDelete, async (ctx) => { const s = await scopeOf(ctx); return remove(ctx, s.principal, null, ctx.params.channel); });
  handle(routes.notificationsServerTest, async (ctx) => { const s = await scopeOf(ctx); return test(ctx, s.principal, null, ctx.params.channel); });
  handle(routes.notificationsServerDeliveries, (ctx) => deliveries(ctx, ctx.principal!, null));

  // ---- Switches (the owner's)
  handle(routes.notificationsSettingsGet, async (ctx) => ({ allowPrivateWebhookTargets: await allowsPrivateTargets(ctx.deps.db, ctx.principal!.organisationId) }));
  handle(routes.notificationsSettingsUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const allow = ctx.body.allowPrivateWebhookTargets;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would ${allow ? "allow" : "refuse"} webhooks to private network addresses.`, wouldDo: [{ action: "change notification settings", target: "notifications" }], warnings: allow ? ["A project admin could then point a webhook at the server's own internal services."] : [] });
    }
    await db.transaction(async (tx) => {
      await tx.insert(notificationSetting).values({ organisationId: principal.organisationId, allowPrivateWebhookTargets: allow, updatedAt: clock() })
        .onConflictDoUpdate({ target: notificationSetting.organisationId, set: { allowPrivateWebhookTargets: allow, updatedAt: clock() } });
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsSettingsUpdate!, target: { type: "notification_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { allowPrivateWebhookTargets: allow } });
    });
    return { allowPrivateWebhookTargets: allow };
  });

  // ---- SMTP (the owner's)
  const toSmtp = (s: typeof smtpSetting.$inferSelect): SmtpSettings => ({ host: s.host, port: s.port, tls: s.tls, username: s.username, passwordSet: !!s.password, from: s.fromAddress });
  const current = async (db: Db, organisationId: string) => (await db.select().from(smtpSetting).where(eq(smtpSetting.organisationId, organisationId)))[0];

  handle(routes.notificationsSmtpGet, async (ctx) => { const s = await current(ctx.deps.db, ctx.principal!.organisationId); return { smtp: s ? toSmtp(s) : null }; });

  handle(routes.notificationsSmtpUpdate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const principal = ctx.principal!;
    const b = ctx.body;
    const before = await current(db, principal.organisationId);
    if (b.username && !b.password && !before?.password) throw validationFailed([{ in: "body", path: "password", message: "A password is needed with a username the first time." }]);
    const values = {
      host: b.host, port: b.port, tls: b.tls, fromAddress: b.from, updatedAt: clock(),
      username: b.username === undefined ? (before?.username ?? null) : b.username,
      password: b.username === null ? null : b.password ? encrypt(b.password, key) : (before?.password ?? null),
    };
    const detail = { host: b.host, port: b.port, tls: b.tls, from: b.from, username: values.username, changedLogin: !!b.password };
    if (ctx.dryRun) return ctx.plan({ summary: `Would save the SMTP settings (${b.host}:${b.port}, ${b.tls}).`, wouldDo: [{ action: "save SMTP settings", target: b.host, detail: JSON.parse(JSON.stringify(detail)) as Record<string, never> }], warnings: b.tls === "none" && values.password ? ["The password would be sent in plain text. Use tls or starttls unless the relay is on a trusted network."] : [] });
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.insert(smtpSetting).values({ organisationId: principal.organisationId, ...values }).onConflictDoUpdate({ target: smtpSetting.organisationId, set: values }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsSmtpUpdate!, target: { type: "smtp_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail });
      return r!;
    });
    return { smtp: toSmtp(saved) };
  });

  handle(routes.notificationsSmtpDelete, async (ctx) => {
    const { db } = ctx.deps;
    const principal = ctx.principal!;
    if (ctx.dryRun) return ctx.plan({ summary: "Would remove the SMTP settings.", wouldDo: [{ action: "remove SMTP settings", target: "smtp" }], warnings: ["Email channels stay but cannot send until settings are saved again."] });
    await db.transaction(async (tx) => {
      await tx.delete(smtpSetting).where(eq(smtpSetting.organisationId, principal.organisationId));
      await recordAudit(tx, { by: principal, action: routeAuditAction.notificationsSmtpDelete!, target: { type: "smtp_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { removed: true } });
    });
    return { removed: true as const };
  });

  handle(routes.notificationsSmtpTest, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const principal = ctx.principal!;
    const smtp = await loadSmtp(db, key, principal.organisationId);
    if (!smtp) throw conflict("smtp_not_configured", "No SMTP settings are saved.", "Save them first.");
    const [me] = await db.select({ email: user.email }).from(user).where(eq(user.id, principal.userId));
    const to = ctx.body.to ?? me!.email;
    if (ctx.dryRun) return ctx.plan({ summary: `Would send a test email to ${to} through ${smtp.host}:${smtp.port}.`, wouldDo: [{ action: "send test email", target: to }], warnings: [] });
    let error: string | null = null;
    try {
      await sendMail(smtp, { to: [to], subject: "[Basecamp] Test email", text: "This is a test email from Nomad Basecamp. If you can read it, email notifications will work.\n" }, undefined, clock());
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 300) : "The email could not be sent.";
    }
    await recordAudit(db, { by: principal, action: routeAuditAction.notificationsSmtpTest!, target: { type: "smtp_settings", id: principal.organisationId }, organisationId: principal.organisationId, ip: ctx.ip, detail: { ok: error === null } });
    return { ok: error === null, to, error };
  });
};

