import { and, asc, eq, inArray, isNull, lte, notExists, or, sql } from "drizzle-orm";
import { notificationEvents, notificationLimits } from "@onenomad/schema/entities/notification";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { decrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { app, appEvent, notificationChannel, notificationDelivery, notificationSetting, project, smtpSetting } from "../db/schema.ts";
import { logError, type Logger } from "../logger.ts";
import { describe, discordBody, emailMessage, jsonBody, slackBody, type EventView } from "./message.ts";
import { sendMail, type SmtpConfig, type SmtpOptions } from "./smtp.ts";
import { postJson, PRIVATE_TARGET_MESSAGE, resolveTarget, type Lookup } from "./target.ts";

// Delivery (F24): reads the `app_event` rows nobody has handled, oldest first, and for each makes one `notification_delivery` row per channel that is on for
// it (the event's project's channels, and the server's channels, which hear every project), then sends the ones that are due. A failed send is tried again after 30 seconds and again after 5 minutes (three tries); the event is handled when no
// delivery of it is still waiting. Nothing here is on the path of a deploy: it runs from its own timer (scheduler.ts) and the deploy only writes a row.

export type ChannelRow = typeof notificationChannel.$inferSelect;

export interface NotifyDeps {
  db: Db;
  key: Buffer;
  clock: () => Date;
  /** The server's public address: where the links in a message point. */
  baseUrl: string;
  log?: Logger;
  smtpOptions?: SmtpOptions;
  /** Tests only: how a webhook's name is resolved. Default: the system resolver. */
  lookup?: Lookup;
}

/** Waits before the second and the third try. */
export const RETRY_AFTER_MS = [30_000, 5 * 60_000] as const;
const WEBHOOK_TIMEOUT_MS = 10_000;
const BATCH = 50;

/** The channel switch an event type goes through: a recovery follows its outage's switch. */
export const switchOf = (type: string): string => (type === "app.recovered" ? "app.down" : type === "domain.recovered" ? "domain.misconfigured" : type);
const KNOWN: readonly string[] = [...notificationEvents, "app.recovered", "domain.recovered"];

interface ChannelConfig { url?: string; to?: string[] }
export const readConfig = (row: Pick<ChannelRow, "config">, key: Buffer): ChannelConfig => JSON.parse(decrypt(row.config, key)) as ChannelConfig;

/** Whether the owner has allowed webhooks to private addresses. */
export async function allowsPrivateTargets(db: Db, organisationId: string): Promise<boolean> {
  const [s] = await db.select().from(notificationSetting).where(eq(notificationSetting.organisationId, organisationId));
  return s?.allowPrivateWebhookTargets ?? false;
}

export async function loadSmtp(db: Db, key: Buffer, organisationId: string): Promise<SmtpConfig | null> {
  const [s] = await db.select().from(smtpSetting).where(eq(smtpSetting.organisationId, organisationId));
  return s ? { host: s.host, port: s.port, tls: s.tls as SmtpConfig["tls"], username: s.username, password: s.password ? decrypt(s.password, key) : null, from: s.fromAddress } : null;
}

/** What went wrong without the address (it carries a token) or anything else a log line must not hold. */
const why = (e: unknown): string => {
  const x = e as { name?: string; code?: string; cause?: { code?: string } };
  if (x?.name === "TimeoutError" || x?.name === "AbortError") return "The receiver did not answer within 10 seconds.";
  const code = x?.code ?? x?.cause?.code;
  return code ? `Could not reach the receiver (${code}).` : "Could not reach the receiver.";
};

/** Sends one message to one channel. Returns null when it arrived, else why it did not. Never throws. */
export async function sendToChannel(d: NotifyDeps, channel: ChannelRow, view: EventView, smtp: SmtpConfig | null): Promise<string | null> {
  const message = describe(view);
  try {
    const cfg = readConfig(channel, d.key);
    if (channel.kind === "email") {
      if (!smtp) return "Email is not set up: the owner has not saved SMTP settings.";
      try {
        await sendMail(smtp, { to: cfg.to ?? [], ...emailMessage(message) }, d.smtpOptions, d.clock());
      } catch (e) {
        return e instanceof Error ? e.message.slice(0, 300) : "The email could not be sent.";
      }
      return null;
    }
    const body = channel.format === "slack" ? slackBody(message) : channel.format === "discord" ? discordBody(message, view.at) : jsonBody(view, message);
    try {
      const target = await resolveTarget(cfg.url!, await allowsPrivateTargets(d.db, channel.organisationId), d.lookup);
      if (!target.ok) return target.refused === "private" ? `${PRIVATE_TARGET_MESSAGE} Nothing was sent.` : "The receiver's name could not be resolved.";
      const status = await postJson(cfg.url!, JSON.stringify(body), target, WEBHOOK_TIMEOUT_MS);
      return status >= 200 && status < 300 ? null : `The receiver answered ${status}.`;
    } catch (e) {
      return why(e);
    }
  } catch {
    return "The channel's settings could not be read.";
  }
}

type EventRow = typeof appEvent.$inferSelect;
function viewOf(d: NotifyDeps, e: EventRow, p: { slug: string; name: string } | null, a: { slug: string; name: string } | null): EventView {
  return { id: e.id, type: e.type, at: e.createdAt, project: p, app: a, detail: e.detail, baseUrl: d.baseUrl.replace(/\/+$/, "") };
}

const names = { p: { slug: project.slug, name: project.name }, a: { slug: app.slug, name: app.name } };

/** One pass: make deliveries for unhandled events, send the due ones, mark events handled. */
export async function deliverPending(d: NotifyDeps): Promise<void> {
  const { db } = d;
  const now = d.clock();

  const events = await db.select().from(appEvent).where(isNull(appEvent.handledAt)).orderBy(asc(appEvent.createdAt), asc(appEvent.id)).limit(BATCH);
  const touched: string[] = [];
  for (const e of events) {
    if (!KNOWN.includes(e.type)) { touched.push(e.id); continue; }
    const channels = await db.select().from(notificationChannel).where(and(
      eq(notificationChannel.organisationId, e.organisationId),
      e.projectId ? or(eq(notificationChannel.projectId, e.projectId), isNull(notificationChannel.projectId)) : isNull(notificationChannel.projectId),
      sql`${switchOf(e.type)} = any(${notificationChannel.events})`,
    ));
    for (const c of channels) {
      await db.insert(notificationDelivery).values({ id: newId(idPrefixes.notificationDelivery), organisationId: e.organisationId, channelId: c.id, eventId: e.id, nextAttemptAt: now }).onConflictDoNothing();
    }
    touched.push(e.id);
  }

  const due = await db.select({ delivery: notificationDelivery, event: appEvent, ...names }).from(notificationDelivery)
    .innerJoin(appEvent, eq(appEvent.id, notificationDelivery.eventId))
    .leftJoin(project, eq(project.id, appEvent.projectId)).leftJoin(app, eq(app.id, appEvent.appId))
    .where(and(eq(notificationDelivery.status, "pending"), lte(notificationDelivery.nextAttemptAt, now)))
    .orderBy(asc(notificationDelivery.createdAt)).limit(BATCH * 2);
  const smtpByOrg = new Map<string, SmtpConfig | null>();
  for (const { delivery, event, p, a } of due) {
    try {
      const [channel] = await db.select().from(notificationChannel).where(eq(notificationChannel.id, delivery.channelId));
      if (!channel) continue;
      if (!channel.events.includes(switchOf(event.type))) {
        await db.update(notificationDelivery).set({ status: "skipped" }).where(eq(notificationDelivery.id, delivery.id));
        continue;
      }
      if (!smtpByOrg.has(channel.organisationId)) smtpByOrg.set(channel.organisationId, channel.kind === "email" ? await loadSmtp(db, d.key, channel.organisationId) : null);
      const error = await sendToChannel(d, channel, viewOf(d, event, p, a), smtpByOrg.get(channel.organisationId) ?? null);
      const attempts = delivery.attempts + 1;
      if (error === null) await db.update(notificationDelivery).set({ status: "sent", attempts, lastError: null, sentAt: d.clock() }).where(eq(notificationDelivery.id, delivery.id));
      else if (attempts >= notificationLimits.attempts) await db.update(notificationDelivery).set({ status: "failed", attempts, lastError: error }).where(eq(notificationDelivery.id, delivery.id));
      else await db.update(notificationDelivery).set({ attempts, lastError: error, nextAttemptAt: new Date(d.clock().getTime() + RETRY_AFTER_MS[attempts - 1]!) }).where(eq(notificationDelivery.id, delivery.id));
      touched.push(event.id);
    } catch (e) {
      if (d.log) logError(d.log, e, "A notification could not be delivered; it is tried again.", { deliveryId: delivery.id });
    }
  }

  // Handled: nothing of the event is still waiting to be sent.
  if (touched.length > 0) {
    await db.update(appEvent).set({ handledAt: d.clock() }).where(and(
      inArray(appEvent.id, touched), isNull(appEvent.handledAt),
      notExists(db.select({ one: sql`1` }).from(notificationDelivery).where(and(eq(notificationDelivery.eventId, appEvent.id), eq(notificationDelivery.status, "pending")))),
    ));
  }
}
