import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

// Notifications (F24): channels that hear about deploy failures, apps going down and coming back, cron failures and backup failures.
// A project's admins manage the project's channels; the owner manages the server's channels (the server's own events, such as a platform
// backup failure, and every project's events) and the SMTP settings that email channels send through. A webhook's address carries a token, so it is write-only: shown masked.

/** `app.down` also covers its recovery, and `domain.misconfigured` its own (`domain.recovered`): one switch, two messages. `update.waiting` is the server's: a newer release that Update Automatically did not install because it has breaking changes. `disk.high` is the server's too: the disk is 85% full (sent again only after it has been below 80%). */
export const notificationEvents = ["deploy.failed", "app.down", "cron.failed", "backup.failed", "domain.misconfigured", "update.waiting", "disk.high"] as const;
export const notificationKinds = ["webhook", "email"] as const;
export const webhookFormats = ["slack", "discord", "json"] as const;
export const smtpTlsModes = ["none", "starttls", "tls"] as const;
export const deliveryStatuses = ["pending", "sent", "failed", "skipped"] as const;
export const notificationLimits = { maxChannelsPerScope: 20, maxRecipients: 10, attempts: 3 } as const;

const eventList = z.array(z.enum(notificationEvents)).max(notificationEvents.length);

export const channelSchema = z.object({
  id: idSchema(idPrefixes.notificationTarget),
  projectId: idSchema(idPrefixes.project).nullable().describe("The project it belongs to; null for a server channel (the owner's: it hears the server's own events and every project's)."),
  name: z.string(),
  kind: openEnum(notificationKinds),
  format: openEnum(webhookFormats).nullable().describe("A webhook's message format; null for email."),
  url: z.string().nullable().describe("A webhook's address with the path and query hidden (it carries a token): `https://hooks.slack.com/…a1b2`. Null for email."),
  to: z.array(z.string()).describe("An email channel's recipients; empty for a webhook."),
  events: z.array(openEnum(notificationEvents)).describe("The events it hears about. Defaults to all of them."),
  createdAt: timestamp,
  updatedAt: timestamp,
}).meta({ id: "NotificationChannel" });
export type Channel = z.infer<typeof channelSchema>;

export const channelListSchema = z.object({ items: z.array(channelSchema) }).meta({ id: "NotificationChannelList" });

const webhookUrl = z.url().max(2000).refine((u) => /^https?:\/\//.test(u), "Use an http or https address.");
const recipients = z.array(z.email().max(254)).min(1).max(notificationLimits.maxRecipients);

export const createChannelInputSchema = z.object({
  name: z.string().trim().min(1).max(60),
  kind: z.enum(notificationKinds),
  url: webhookUrl.optional().describe("A webhook's address. Required for `webhook`."),
  format: z.enum(webhookFormats).optional().describe("A webhook's message format. Default `json`."),
  to: recipients.optional().describe("An email channel's recipients. Required for `email`; needs the owner's SMTP settings."),
  events: eventList.optional().describe("The events it hears about. Default: every event."),
}).superRefine((v, ctx) => {
  if (v.kind === "webhook" && !v.url) ctx.addIssue({ code: "custom", path: ["url"], message: "A webhook needs an address." });
  if (v.kind === "email" && !v.to) ctx.addIssue({ code: "custom", path: ["to"], message: "An email channel needs at least one recipient." });
  if (v.kind === "webhook" && v.to) ctx.addIssue({ code: "custom", path: ["to"], message: "A webhook has no recipients." });
  if (v.kind === "email" && (v.url || v.format)) ctx.addIssue({ code: "custom", path: [v.url ? "url" : "format"], message: "An email channel has no address or format." });
}).meta({ id: "CreateNotificationChannelInput" });

export const updateChannelInputSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  url: webhookUrl.optional().describe("Replaces a webhook's address."),
  format: z.enum(webhookFormats).optional(),
  to: recipients.optional(),
  events: eventList.optional().describe("Replaces the list of events it hears about. An empty list silences it."),
}).meta({ id: "UpdateNotificationChannelInput" });

export const channelTestSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable().describe("Why the test message did not arrive (never the address); null when it did."),
}).meta({ id: "NotificationChannelTest" });

export const deliverySchema = z.object({
  id: idSchema(idPrefixes.notificationDelivery),
  channelId: idSchema(idPrefixes.notificationTarget),
  channelName: z.string(),
  eventId: idSchema(idPrefixes.event),
  event: openEnum([...notificationEvents, "app.recovered", "domain.recovered"] as const),
  status: openEnum(deliveryStatuses),
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  createdAt: timestamp,
  sentAt: timestamp.nullable(),
}).meta({ id: "NotificationDelivery" });
export type Delivery = z.infer<typeof deliverySchema>;

export const deliveryListSchema = z.object({ items: z.array(deliverySchema) }).meta({ id: "NotificationDeliveryList", description: "The most recent deliveries, newest first (at most 50)." });

export const smtpSettingsSchema = z.object({
  host: z.string(),
  port: z.number().int(),
  tls: openEnum(smtpTlsModes),
  username: z.string().nullable(),
  passwordSet: z.boolean().describe("The password is never shown."),
  from: z.string().describe("The sender address of every email."),
}).meta({ id: "SmtpSettings" });
export type SmtpSettings = z.infer<typeof smtpSettingsSchema>;

export const smtpStateSchema = z.object({ smtp: smtpSettingsSchema.nullable().describe("Null until the owner has set it up.") }).meta({ id: "SmtpState" });

export const updateSmtpInputSchema = z.object({
  host: z.string().trim().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  tls: z.enum(smtpTlsModes).describe("`tls`: encrypted from the first byte (port 465). `starttls`: upgrade after hello (port 587). `none`: plain text, for a relay on a trusted network."),
  username: z.string().trim().min(1).max(200).nullable().optional(),
  password: z.string().min(1).max(500).optional().describe("Write-only. Leave out to keep the one saved."),
  from: z.email().max(254),
}).meta({ id: "UpdateSmtpInput" });

export const smtpTestInputSchema = z.object({ to: z.email().max(254).optional().describe("Where to send the test message. Default: the caller's own address.") }).meta({ id: "SmtpTestInput" });
export const smtpTestSchema = z.object({ ok: z.boolean(), to: z.string(), error: z.string().nullable() }).meta({ id: "SmtpTest" });
export const notificationSettingsSchema = z.object({
  allowPrivateWebhookTargets: z.boolean().describe("Webhooks may go to private, loopback and link-local addresses (a receiver on your own network). Off by default: a project admin could otherwise aim one at the server's internal services."),
}).meta({ id: "NotificationSettings" });
export const updateNotificationSettingsInputSchema = notificationSettingsSchema.meta({ id: "UpdateNotificationSettingsInput" });
export const smtpRemovedSchema =z.object({ removed: z.literal(true) }).meta({ id: "SmtpRemoved" });
