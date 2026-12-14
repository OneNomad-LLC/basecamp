import { idSchema } from "@onenomad/schema/entities/common";
import { notificationEvents, smtpTlsModes, webhookFormats, type Delivery } from "@onenomad/schema/entities/notification";
import { doctorText } from "@onenomad/schema/entities/doctor";
import { updateText } from "@onenomad/schema/entities/update";
import { usageRanges } from "@onenomad/schema/entities/usage";
import { idPrefixes } from "@onenomad/schema/ids";
import { z } from "zod";
import { project, tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// The server as a whole, which is the owner's: its health, its backups' settings, the notification channels that belong to no project,
// SMTP, and the settings of a database and a bucket. A secret that goes in (the backup bucket's key, the SMTP password) never comes back out, in text or data.
const backupId = idSchema(idPrefixes.backup).describe("Backup id (`bak_...`), from list_backups.");
const channel = z.string().min(1).describe("The channel's name or id (`ntf_...`).");
const events = z.array(z.enum(notificationEvents));
const channelFields = {
  url: z.string().optional().describe("A webhook's address (it carries a token and is never shown again)."),
  format: z.enum(webhookFormats).optional().describe("A webhook's message format."),
  to: z.array(z.string()).optional().describe("An email channel's recipients; the owner must have saved SMTP settings."),
  events: events.optional().describe("The events it hears about: `deploy.failed`, `app.down` (also sends the recovery), `cron.failed`, `backup.failed`, `domain.misconfigured` (also sends the recovery), `update.waiting` (a server channel only: a newer release with breaking changes that automatic updates did not install), `disk.high` (a server channel only: the disk is 85% full)."),
};
type Format = (typeof webhookFormats)[number];
type NotificationEvent = (typeof notificationEvents)[number];
const channelBody = (a: { name?: string; url?: string; format?: Format; to?: string[]; events?: NotificationEvent[] }) =>
  dropUndefined({ name: a.name, url: a.url, format: a.format, to: a.to, events: a.events });
const deliveryLines = (items: Delivery[]) =>
  `${plural(items.length, "delivery")}.${items.map((d) => `\n${d.createdAt} ${d.channelName} ${d.event}: ${d.status}, ${plural(d.attempts, "try")}${d.lastError ? `, ${d.lastError}` : ""}`).join("")}`;
const channelLine = (c: { name: string; kind: string; format: string | null; url: string | null; to: string[]; events: string[] }) =>
  `${c.name} ${c.kind}${c.format ? ` (${c.format})` : ""} -> ${c.kind === "email" ? c.to.join(", ") : c.url}: ${c.events.join(", ") || "silenced"}`;

export const serverTools: ToolDef[] = [
  tool({
    name: "server_doctor", title: "Check the server's health", ops: ["serverDoctor"], input: z.object({}),
    description: "Check the server: disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, services and object storage. Each check is `ok`, `warn` or `fail` with what was found and what to do. It answers whatever it finds: read `ok`. Owner only; needs the `deploy` scope.",
    run: async (_a, { client, signal }) => { const r = await client.serverDoctor({ signal }); return read(r, doctorText(r)); },
  }),

  // ---- The server's own updates
  tool({
    name: "get_server_update", title: "Get the server's update state", ops: ["serverUpdateGet"], input: z.object({}),
    description: "The server's version, the releases newer than it (`releases`, newest first, each with its notes and whether it has breaking changes), whether the update to the newest crosses a breaking release (`breaking`), the two switches (`checkAutomatically`, `updateAutomatically`), whether an update can be started from here (`canUpdate`; when false, `command` is what a person runs on the server) and how the last update went (`update.state`: none, requested, running, succeeded or failed, with the end of its log). Owner only; needs the `deploy` scope.",
    run: async (_a, { client, signal }) => { const u = await client.serverUpdateGet({ signal }); return read(u, updateText(u)); },
  }),
  tool({
    name: "check_server_update", title: "Check for a newer release now", ops: ["serverUpdateCheck"], input: z.object({}),
    description: "Ask GitHub's public releases for a newer version now, instead of waiting for the 6-hourly check, and answer with the state as get_server_update does. A check that fails says why in `checkError` and keeps the releases of the last one that worked. With `updateAutomatically` on, a newer release without breaking changes is started by this check. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.serverUpdateCheck({ dryRun: dry(a), signal }), updateText),
  }),
  tool({
    name: "set_server_update_settings", title: "Change the server's update switches", ops: ["serverUpdateSettings"], idempotent: true,
    input: z.object({
      check_automatically: z.boolean().optional().describe("Ask GitHub for new releases every 6 hours. Default on."),
      update_automatically: z.boolean().optional().describe("Install a newer release by itself when a check finds one. Default off. A release with breaking changes is never installed automatically."),
    }),
    description: "Turn the 6-hourly check for new releases and automatic updates on or off; a switch left out is kept. Turn automatic updates on only when the owner asked for it: the server then restarts on its own. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(
      await client.serverUpdateSettings({ body: dropUndefined({ checkAutomatically: a.check_automatically, updateAutomatically: a.update_automatically }), dryRun: dry(a), signal }),
      (u) => `Check automatically: ${u.checkAutomatically ? "on" : "off"}. Update automatically: ${u.updateAutomatically ? "on" : "off"}.`),
  }),
  tool({
    name: "start_server_update", title: "Update the server", ops: ["serverUpdateStart"], destructive: true,
    input: z.object({
      version: z.string().optional().describe("One of the versions in get_server_update's `releases`. Default: the newest."),
      accept_breaking: z.boolean().optional().describe("Go ahead although a release on the way has breaking changes. Only after the owner has read those notes and agreed."),
    }),
    description: "Replace the running server with a newer release. The updater on the server does it and the server restarts, so calls fail for a moment: poll get_server_update until `update.state` is `succeeded` or `failed` (a failed update puts the old version back). Refused with `conflict` when an update is already requested or running, when the version is not on offer, when a release on the way has breaking changes and `accept_breaking` is not true (show the owner the notes of the releases in `detail.versions` first), and when the server has no updater: then tell the owner the command in the hint (`sudo camp-admin upgrade --version <version>`), which only a person on the server can run. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(
      await client.serverUpdateStart({ body: dropUndefined({ version: a.version, acceptBreaking: a.accept_breaking }), dryRun: dry(a), signal }),
      (u) => `The update to ${u.update.version} is requested. The server restarts during it. Poll get_server_update until update.state is succeeded or failed.`),
  }),
  tool({
    name: "get_host_usage", title: "Get the server's CPU, memory and disk", ops: ["usageHost"],
    input: z.object({ range: z.enum(usageRanges).default("1h").describe("How far back: `1h` or `24h` by the minute, `7d` by the hour.") }),
    description: "The server's own CPU, memory and the free disk of its data directory over the last hour, day or 7 days. Returns `{ points, latest, resolution, ... }`. Owner only.",
    run: async (a, { client, signal }) => {
      const u = await client.usageHost({ query: { range: a.range }, signal });
      const l = u.latest;
      return read(u, l ? `Now CPU ${l.cpuPercent}%, memory ${l.memoryUsedBytes} of ${l.memoryTotalBytes} bytes, disk ${l.diskFreeBytes} of ${l.diskTotalBytes} bytes free (${plural(u.points.length, "sample")} over ${a.range}).` : `No host usage in the last ${a.range}.`);
    },
  }),

  // ---- Backups
  tool({
    name: "get_backup", title: "Get a backup", ops: ["backupsGet"], input: z.object({ backup_id: backupId }),
    description: "One backup: target, status, size, when, whether the copy off the server worked (`remote`) and why it failed. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => {
      const b = await client.backupsGet({ params: { backup: a.backup_id }, signal });
      return read(b, `${b.id} ${b.target} ${b.startedAt}: ${b.status}${b.sizeBytes !== null ? `, ${b.sizeBytes} bytes` : ""}, copy off the server: ${b.remote.status}${b.error ? `, ${b.error}` : ""}.`);
    },
  }),
  tool({
    name: "get_backup_settings", title: "Get the backup settings", ops: ["backupsSettingsGet"], input: z.object({}),
    description: "The backup schedule (`dailyAt`, server time), how many daily and weekly backups are kept, and the off-server S3 target (never its secret key). Owner only; needs the `deploy` scope.",
    run: async (_a, { client, signal }) => {
      const s = await client.backupsSettingsGet({ signal });
      return read(s, `Daily at ${s.dailyAt}, keeping ${s.keepDaily} daily and ${s.keepWeekly} weekly. ${s.offServer ? `Off-server copy to ${s.offServer.bucket} at ${s.offServer.endpoint}.` : "No off-server copy."}`);
    },
  }),
  tool({
    name: "update_backup_settings", title: "Change the backup settings", ops: ["backupsSettingsUpdate"], idempotent: true,
    input: z.object({
      daily_at: z.string().optional().describe("`HH:MM`, 24 hours, server time."),
      keep_daily: z.number().int().min(1).max(60).optional(), keep_weekly: z.number().int().min(0).max(52).optional(),
      off_server: z.object({
        endpoint: z.string().describe("An S3-compatible address, for example `https://s3.eu-central-1.amazonaws.com`."), region: z.string(), bucket: z.string(), access_key_id: z.string(),
        secret_access_key: z.string().optional().describe("Write-only: it is never shown again. Leave out to keep the one saved."), prefix: z.string().optional().describe("Every object key starts with this. No leading slash."),
      }).nullable().optional().describe("The off-server target; null removes it. Leave the field out to keep it as it is."),
    }),
    description: "Change the daily backup time, how many are kept, or the off-server S3 target. Fields left out are kept. The target's secret key goes in and is never returned. Run test_backup_target after changing the target. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => {
      const o = a.off_server;
      const offServer = o === undefined ? undefined : o === null ? null : dropUndefined({ endpoint: o.endpoint, region: o.region, bucket: o.bucket, accessKeyId: o.access_key_id, secretAccessKey: o.secret_access_key, prefix: o.prefix });
      return written(await client.backupsSettingsUpdate({ body: dropUndefined({ dailyAt: a.daily_at, keepDaily: a.keep_daily, keepWeekly: a.keep_weekly, offServer }), dryRun: dry(a), signal }),
        (s) => `Backups daily at ${s.dailyAt}, keeping ${s.keepDaily} daily and ${s.keepWeekly} weekly. ${s.offServer ? `Off-server copy to ${s.offServer.bucket}.` : "No off-server copy."}`);
    },
  }),
  tool({
    name: "test_backup_target", title: "Test the off-server backup bucket", ops: ["backupsTestTarget"], input: z.object({}),
    description: "Write a small object to the saved off-server bucket and delete it again. Answers `{ ok, error }` either way: read `ok`. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.backupsTestTarget({ dryRun: dry(a), signal }), (r) => (r.ok ? "The off-server bucket accepted a test object." : `The off-server bucket did not work: ${r.error}`)),
  }),
  tool({
    name: "delete_backup", title: "Delete a backup", ops: ["backupsDelete"], destructive: true, idempotent: true, input: z.object({ backup_id: backupId }),
    description: "Delete a backup: its local file and its record. The copy in the off-server bucket is left to that bucket's own rules. Cannot be undone. Owner only; needs the `delete` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.backupsDelete({ params: { backup: a.backup_id }, dryRun: dry(a), signal }), (r) => `Deleted ${r.id}.`),
  }),

  // ---- Notifications
  tool({
    name: "update_notification_channel", title: "Change a notification channel", ops: ["notificationsUpdate"], idempotent: true,
    input: z.object({ project, channel, name: z.string().min(1).max(60).optional(), ...channelFields }),
    description: "Change a project channel's name, address, format, recipients or events; fields left out are kept, and `events` replaces the list (empty silences it). Needs the `deploy` scope and a project admin. Run test_notification_channel afterwards.",
    run: async (a, { client, signal }) => written(await client.notificationsUpdate({ params: { project: a.project, channel: a.channel }, body: channelBody(a), dryRun: dry(a), signal }), (c) => `Updated ${channelLine(c)}`),
  }),
  tool({
    name: "list_notification_deliveries", title: "List a project's notification deliveries", ops: ["notificationsDeliveries"], input: z.object({ project }),
    description: "The project's most recent notification deliveries (up to 50, newest first): which event went to which channel, whether it arrived, how many tries and why it failed. Needs the `deploy` scope and a project admin. Returns `{ items }`.",
    run: async (a, { client, signal }) => { const l = await client.notificationsDeliveries({ params: { project: a.project }, signal }); return read(l, deliveryLines(l.items)); },
  }),
  tool({
    name: "list_server_notification_channels", title: "List the server's notification channels", ops: ["notificationsServerList"], input: z.object({}),
    description: "List the server's own notification channels. They hear the server's own events (such as a platform backup failure) and every project's. A webhook's address is masked. Owner only; needs the `deploy` scope. Returns `{ items }`.",
    run: async (_a, { client, signal }) => { const l = await client.notificationsServerList({ signal }); return read(l, `${plural(l.items.length, "channel")}${l.items.map((c) => `\n${channelLine(c)}`).join("")}`); },
  }),
  tool({
    name: "add_server_notification_channel", title: "Add a server notification channel", ops: ["notificationsServerCreate"],
    input: z.object({ name: z.string().min(1).max(60).describe("A name for the channel, unique among the server's."), kind: z.enum(["webhook", "email"]), ...channelFields }),
    description: "Add a server channel (a Slack, Discord or JSON webhook, or an email list). It hears the server's own events and every project's: one channel with `app.down` tells you when any app on the server stops answering, with no channel to add per project. A webhook needs `url`, an email channel needs `to` and the SMTP settings (otherwise `conflict`, reason `smtp_not_configured`). Run test_server_notification_channel afterwards. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.notificationsServerCreate({ body: { ...channelBody(a), kind: a.kind, name: a.name }, dryRun: dry(a), signal }), (c) => `Added ${c.name} (${c.kind}), for ${c.events.join(", ") || "no events"}.`),
  }),
  tool({
    name: "update_server_notification_channel", title: "Change a server notification channel", ops: ["notificationsServerUpdate"], idempotent: true,
    input: z.object({ channel, name: z.string().min(1).max(60).optional(), ...channelFields }),
    description: "Change a server channel's name, address, format, recipients or events; fields left out are kept, and `events` replaces the list. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.notificationsServerUpdate({ params: { channel: a.channel }, body: channelBody(a), dryRun: dry(a), signal }), (c) => `Updated ${channelLine(c)}`),
  }),
  tool({
    name: "remove_server_notification_channel", title: "Remove a server notification channel", ops: ["notificationsServerDelete"], destructive: true, idempotent: true, input: z.object({ channel }),
    description: "Delete a server channel and its delivery history. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.notificationsServerDelete({ params: { channel: a.channel }, dryRun: dry(a), signal }), () => `Deleted the server channel ${a.channel}.`),
  }),
  tool({
    name: "test_server_notification_channel", title: "Send a test to a server channel", ops: ["notificationsServerTest"], input: z.object({ channel }),
    description: "Send a test message to a server channel now. Returns `{ ok, error }`: `error` says why it did not arrive (never the address). Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.notificationsServerTest({ params: { channel: a.channel }, dryRun: dry(a), signal }), (r) => (r.ok ? `The test message to ${a.channel} was sent.` : `The test message to ${a.channel} did not arrive: ${r.error}`)),
  }),
  tool({
    name: "list_server_notification_deliveries", title: "List the server channels' deliveries", ops: ["notificationsServerDeliveries"], input: z.object({}),
    description: "The most recent deliveries of the server's channels (up to 50, newest first). Owner only; needs the `deploy` scope. Returns `{ items }`.",
    run: async (_a, { client, signal }) => { const l = await client.notificationsServerDeliveries({ signal }); return read(l, deliveryLines(l.items)); },
  }),
  tool({
    name: "get_smtp_settings", title: "Get the SMTP settings", ops: ["notificationsSmtpGet"], input: z.object({}),
    description: "The SMTP settings that email channels send through: host, port, TLS mode, user, sender, and `passwordSet`. The password is never shown. `smtp` is null until the owner has set it up. Owner only; needs the `deploy` scope.",
    run: async (_a, { client, signal }) => {
      const r = await client.notificationsSmtpGet({ signal });
      const s = r.smtp;
      return read(r, s ? `SMTP ${s.host}:${s.port} (${s.tls}), user ${s.username ?? "none"}, password ${s.passwordSet ? "set" : "not set"}, from ${s.from}.` : "No SMTP settings: email channels cannot send.");
    },
  }),
  tool({
    name: "update_smtp_settings", title: "Set the SMTP settings", ops: ["notificationsSmtpUpdate"], idempotent: true,
    input: z.object({
      host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535),
      tls: z.enum(smtpTlsModes).describe("`tls`: encrypted from the first byte (port 465). `starttls`: upgrade after hello (port 587). `none`: plain text, for a relay on a trusted network."),
      username: z.string().min(1).max(200).nullable().optional(), password: z.string().min(1).max(500).optional().describe("Write-only: never shown again. Leave out to keep the one saved."),
      from: z.string().min(1).max(254).describe("The sender address of every email."),
    }),
    description: "Set the SMTP settings email channels send through. The password goes in and is never returned. Run test_smtp_settings afterwards. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.notificationsSmtpUpdate({ body: dropUndefined({ host: a.host, port: a.port, tls: a.tls, username: a.username, password: a.password, from: a.from }), dryRun: dry(a), signal }),
      (r) => `SMTP is ${r.smtp ? `${r.smtp.host}:${r.smtp.port} (${r.smtp.tls}), from ${r.smtp.from}, password ${r.smtp.passwordSet ? "set" : "not set"}` : "not set up"}.`),
  }),
  tool({
    name: "remove_smtp_settings", title: "Remove the SMTP settings", ops: ["notificationsSmtpDelete"], destructive: true, idempotent: true, input: z.object({}),
    description: "Remove the SMTP settings, password included. Email channels stay but cannot send until settings are saved again. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.notificationsSmtpDelete({ dryRun: dry(a), signal }), () => "Removed the SMTP settings."),
  }),
  tool({
    name: "test_smtp_settings", title: "Send a test email", ops: ["notificationsSmtpTest"], input: z.object({ to: z.string().optional().describe("Where to send it. Default: the caller's own address.") }),
    description: "Send a test email through the saved SMTP settings. Returns `{ ok, to, error }`. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.notificationsSmtpTest({ body: dropUndefined({ to: a.to }), dryRun: dry(a), signal }), (r) => (r.ok ? `The test email to ${r.to} was sent.` : `The test email to ${r.to} did not arrive: ${r.error}`)),
  }),
  tool({
    name: "get_notification_settings", title: "Get the notification settings", ops: ["notificationsSettingsGet"], input: z.object({}),
    description: "The owner's notification switch: whether webhooks may go to private, loopback and link-local addresses (off by default). Owner only; needs the `deploy` scope.",
    run: async (_a, { client, signal }) => { const s = await client.notificationsSettingsGet({ signal }); return read(s, `Webhooks to private addresses are ${s.allowPrivateWebhookTargets ? "allowed" : "refused"}.`); },
  }),
  tool({
    name: "update_notification_settings", title: "Change the notification settings", ops: ["notificationsSettingsUpdate"], idempotent: true,
    input: z.object({ allow_private_webhook_targets: z.boolean().describe("Allow webhooks to private network addresses. Turn on only for a receiver on your own network: otherwise a project admin could aim one at the server's internal services.") }),
    description: "Allow or refuse webhooks to private, loopback and link-local addresses. Owner only; needs the `deploy` scope. Call with `dry_run: true` first when turning it on.",
    run: async (a, { client, signal }) => written(await client.notificationsSettingsUpdate({ body: { allowPrivateWebhookTargets: a.allow_private_webhook_targets }, dryRun: dry(a), signal }), (s) => `Webhooks to private addresses are now ${s.allowPrivateWebhookTargets ? "allowed" : "refused"}.`),
  }),

  // ---- A database's memory, a bucket's detail and settings
  tool({
    name: "update_database", title: "Change a database's memory", ops: ["storageServicesUpdate"], idempotent: true,
    input: z.object({ database: z.string().min(1).describe("The database's slug or id (`svc_...`)."), memory_mb: z.number().int().min(128).max(16384).describe("The container's memory limit in MiB.") }),
    description: "Change a database's memory limit. The container is recreated on its volume, so it restarts and connections drop for a few seconds; poll get_database until `running`. Owner only; needs the `deploy` scope. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.storageServicesUpdate({ params: { service: a.database }, body: { memoryMb: a.memory_mb }, dryRun: dry(a), signal }), (s) => `${s.slug} is ${s.status} with ${s.memoryMb} MiB. Poll get_database until it is running.`),
  }),
  tool({
    name: "get_bucket", title: "Get a bucket", ops: ["storageBucketsGet"], input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id (`bkt_...`).") }),
    description: "One bucket: status, size limit, endpoint, region, its name on the endpoint, public address, what it holds and the apps it is connected to. `credentials` (the apps' access keys, secrets included) is non-null only if these credentials may read secrets (the owner, a project admin of a connected project, or a token with `secrets:read`). The keys are in the structured result only, never in the text.",
    run: async (a, { client, signal }) => {
      const b = await client.storageBucketsGet({ params: { bucket: a.bucket }, signal });
      return read(b, `${b.name} is ${b.status}${b.statusReason ? ` (${b.statusReason})` : ""}, ${b.public ? "public" : "private"}, ${b.maxSizeMb === null ? "no size limit" : `${b.maxSizeMb} MiB limit`}${b.access.usage ? `, holds ${plural(b.access.usage.objects, "object")} (${b.access.usage.bytes} bytes)` : ""}. ${b.credentials ? "Access keys: see `credentials`." : "Access keys are hidden from these credentials."}`);
    },
  }),
  tool({
    name: "update_bucket", title: "Change a bucket's access or size limit", ops: ["storageBucketsUpdate"], idempotent: true,
    input: z.object({ bucket: z.string().min(1).describe("The bucket's name or id."), public: z.boolean().optional().describe("true: every object readable by anyone who knows its address. false: closed again at once."), max_size_mb: z.number().int().min(1).nullable().optional().describe("A size limit in MiB, or null for none.") }),
    description: "Make a bucket public or private, or change its size limit; say at least one. Public means every object is readable by anyone: call with `dry_run: true` and get the person's agreement before turning it on. Owner only; needs the `deploy` scope.",
    run: async (a, { client, signal }) => written(await client.storageBucketsUpdate({ params: { bucket: a.bucket }, body: dropUndefined({ public: a.public, maxSizeMb: a.max_size_mb }), dryRun: dry(a), signal }), (b) => `${b.name} is ${b.public ? "public" : "private"}, ${b.maxSizeMb === null ? "no size limit" : `${b.maxSizeMb} MiB limit`}.`),
  }),
];
