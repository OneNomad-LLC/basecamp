import { notificationEvents, type Channel } from "@onenomad/schema/entities/notification";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// Notifications (F24): channels that hear about deploy failures, apps going down and recovering, cron failures and backup failures.
// A project's channels need a project admin; `--platform` is the server's own channels (the server's events and every project's), and `smtp` is what email sends through: the owner's.

interface Flags {
  platform?: boolean; webhook?: string; webhookStdin?: boolean; format?: string; email?: string; events?: string; name?: string; yes?: boolean;
  host?: string; port?: string; tls?: string; passwordStdin?: boolean; from?: string; to?: string;
}

const scopeHelp = "The project comes from --project, then CAMP_PROJECT; with --platform it is the server's own channels (owner only). Needs a project admin (or the owner) and, for a token, the `deploy` scope.";
const eventsHelp = `Events: ${notificationEvents.join(", ")}. \`app.down\` also sends the recovery message. Each channel hears about every event unless --events says otherwise.`;

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text.replace(/\r?\n$/, "");
}

function eventList(raw: string | undefined): (typeof notificationEvents)[number][] | undefined {
  if (raw === undefined) return undefined;
  const names = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const bad = names.find((n) => !(notificationEvents as readonly string[]).includes(n));
  if (bad) throw usageError(`"${bad}" is not an event.`, `Use some of: ${notificationEvents.join(", ")}, separated by commas. \`--events ""\` silences the channel.`);
  return names as (typeof notificationEvents)[number][];
}

const addresses = (raw: string): string[] => raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
const where = (c: Channel): string => (c.kind === "email" ? c.to.join(", ") : `${c.url} (${c.format})`);

export default function register(program: Command, ctx: Context): void {
  const notify = program.command("notify").description("Notifications: where deploy failures, apps going down, failed cron jobs and failed backups are sent (webhooks and email)");
  const channels = notify.command("channels").description("The channels of a project (or of the server): list, add, change, remove, test");
  const scoped = (cmd: Command): Command => cmd.option("--platform", "the server's own channels, which hear the server's events (such as a platform backup failure) and every project's (owner only)");

  /** The project's route or the server's, whichever --platform picks. */
  const api = async (opts: Flags) => {
    const client = ctx.client();
    if (opts.platform) return { server: true as const, client };
    return { server: false as const, client, project: await resolveProject(ctx) };
  };

  const list = scoped(channels.command("list").description("List channels with the events each hears about (a webhook's address is shown masked)"))
    .action(async (opts: Flags) => {
      const a = await api(opts);
      const res = a.server ? await a.client.notificationsServerList({ signal: ctx.signal }) : await a.client.notificationsList({ params: { project: a.project }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No channels. Add one: \`${nd} notify channels add ops --webhook <url> --format slack\``);
      ctx.out.result(res, renderTable(["NAME", "KIND", "GOES TO", "EVENTS"], res.items.map((c) => [c.name, c.kind, where(c), c.events.join(", ") || "none (silenced)"]), ctx.out.style));
    });
  helpAfter(list, [`${nd} notify channels list`, `${nd} notify channels list --platform --json`], [exitCodes.forbidden, exitCodes.notFound], scopeHelp);

  const add = scoped(channels.command("add").description("Add a channel: a webhook (Slack, Discord or plain JSON) or an email list"))
    .argument("<name>", "a name for the channel, unique in the project")
    .option("--webhook <url>", "the webhook's address (it carries a token: prefer --webhook-stdin)")
    .option("--webhook-stdin", "read the webhook's address from standard input, so it stays out of shell history")
    .option("--format <format>", "slack, discord or json (default json)")
    .option("--email <addresses>", "email these addresses (comma separated); needs the owner's SMTP settings")
    .option("--events <events>", "only these events, comma separated (default all)")
    .action(async (name: string, opts: Flags) => {
      const url = opts.webhookStdin ? await readStdin(ctx.io.stdin) : opts.webhook;
      if (opts.webhookStdin && !url) throw usageError("Nothing was read from standard input for the webhook's address.", "Pipe it in: `printf '%s' \"$URL\" | camp notify channels add ops --webhook-stdin`.");
      if (url && opts.email) throw usageError("A channel is a webhook or an email list, not both.", "Add two channels.");
      if (!url && !opts.email) throw usageError("Say where it goes: --webhook <url> (or --webhook-stdin) or --email <addresses>.");
      if (opts.email && opts.format) throw usageError("--format is for webhooks.");
      if (opts.format && !["slack", "discord", "json"].includes(opts.format)) throw usageError(`--format must be slack, discord or json, not "${opts.format}".`);
      const events = eventList(opts.events);
      const body = { name, ...(url ? { kind: "webhook" as const, url, ...(opts.format && { format: opts.format as "slack" }) } : { kind: "email" as const, to: addresses(opts.email!) }), ...(events && { events }) };
      const a = await api(opts);
      const res = a.server ? await a.client.notificationsServerCreate({ body, dryRun: ctx.dryRun, signal: ctx.signal }) : await a.client.notificationsCreate({ params: { project: a.project }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Added ${res.name}: ${where(res)}, for ${res.events.join(", ") || "no events"}.`, `Check it arrives: \`${nd} notify channels test ${res.name}${a.server ? " --platform" : ""}\``].join("\n"));
    });
  ctx.supportsDryRun(add);
  helpAfter(add, [`${nd} notify channels add ops --webhook https://hooks.slack.com/services/... --format slack`, `printf '%s' "$URL" | ${nd} notify channels add chat --webhook-stdin --format discord --events deploy.failed,app.down`, `${nd} notify channels add team --email dev@example.com,ops@example.com`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], [eventsHelp, "At most 20 channels per project. Email is refused (exit 11) until the owner has saved SMTP settings.", scopeHelp].join("\n"));

  const update = scoped(channels.command("update").description("Change a channel's name, address, format, recipients or events"))
    .argument("<name>", "the channel's name or id")
    .option("--rename <name>", "a new name")
    .option("--webhook <url>", "a new webhook address")
    .option("--webhook-stdin", "read the new address from standard input")
    .option("--format <format>", "slack, discord or json")
    .option("--email <addresses>", "new recipients (comma separated)")
    .option("--events <events>", "the events it hears about, comma separated; replaces the list (an empty list silences it)")
    .action(async (name: string, opts: Flags & { rename?: string }) => {
      const url = opts.webhookStdin ? await readStdin(ctx.io.stdin) : opts.webhook;
      const events = eventList(opts.events);
      if (opts.format && !["slack", "discord", "json"].includes(opts.format)) throw usageError(`--format must be slack, discord or json, not "${opts.format}".`);
      const body = { ...(opts.rename && { name: opts.rename }), ...(url && { url }), ...(opts.format && { format: opts.format as "slack" }), ...(opts.email && { to: addresses(opts.email) }), ...(events && { events }) };
      if (Object.keys(body).length === 0) throw usageError("Say what to change: --rename, --webhook, --format, --email or --events.");
      const a = await api(opts);
      const res = a.server ? await a.client.notificationsServerUpdate({ params: { channel: name }, body, dryRun: ctx.dryRun, signal: ctx.signal }) : await a.client.notificationsUpdate({ params: { project: a.project, channel: name }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.name}: ${where(res)}, for ${res.events.join(", ") || "no events (silenced)"}.`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} notify channels update ops --events deploy.failed`, `${nd} notify channels update ops --events ""`, `${nd} notify channels update ops --rename pager`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], [eventsHelp, scopeHelp].join("\n"));

  const rm = scoped(channels.command("rm").description("Delete a channel and its delivery history"))
    .argument("<name>", "the channel's name or id")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      const a = await api(opts);
      if (ctx.dryRun) return ctx.out.plan(a.server ? await a.client.notificationsServerDelete({ params: { channel: name }, dryRun: true, signal: ctx.signal }) : await a.client.notificationsDelete({ params: { project: a.project, channel: name }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the channel ${name}`, command: `notify channels rm ${name}` })) await confirmByName(ctx, { prompt: `Delete the channel ${name}? Type its name to confirm:`, accept: [name] });
      ctx.out.result(a.server ? await a.client.notificationsServerDelete({ params: { channel: name }, signal: ctx.signal }) : await a.client.notificationsDelete({ params: { project: a.project, channel: name }, signal: ctx.signal }), `Deleted ${name}.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} notify channels rm ops --yes`, `${nd} notify channels rm ops --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], scopeHelp);

  const test = scoped(channels.command("test").description("Send a test message to a channel now and say whether it arrived"))
    .argument("<name>", "the channel's name or id")
    .action(async (name: string, opts: Flags) => {
      const a = await api(opts);
      const res = a.server ? await a.client.notificationsServerTest({ params: { channel: name }, dryRun: ctx.dryRun, signal: ctx.signal }) : await a.client.notificationsTest({ params: { project: a.project, channel: name }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      if (!res.ok) throw new CliError({ code: "operation_failed", message: `The test message to ${name} did not arrive: ${res.error}`, hint: `Check the address (or the SMTP settings) and run \`${nd} notify channels test ${name}\` again.`, exitCode: exitCodes.operationFailed });
      ctx.out.result(res, `The test message to ${name} was sent.`);
    });
  ctx.supportsDryRun(test);
  helpAfter(test, [`${nd} notify channels test ops`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.operationFailed], scopeHelp);

  const deliveries = scoped(notify.command("deliveries").description("The most recent deliveries: which event went to which channel, whether it arrived and why not"))
    .action(async (opts: Flags) => {
      const a = await api(opts);
      const res = a.server ? await a.client.notificationsServerDeliveries({ signal: ctx.signal }) : await a.client.notificationsDeliveries({ params: { project: a.project }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, "Nothing has been sent yet.");
      ctx.out.result(res, renderTable(["WHEN", "CHANNEL", "EVENT", "STATUS", "TRIES", "ERROR"], res.items.map((d) => [d.createdAt, d.channelName, d.event, d.status, String(d.attempts), d.lastError ?? "-"]), ctx.out.style));
    });
  helpAfter(deliveries, [`${nd} notify deliveries`, `${nd} notify deliveries --platform`], [exitCodes.forbidden, exitCodes.notFound], `A failed send is tried again after 30 seconds and after 5 minutes; \`failed\` means all three tries failed. ${scopeHelp}`);

  const settings = notify.command("settings").description("Whether webhooks may go to private network addresses (owner only; default no)")
    .option("--allow-private-targets", "allow webhooks to private, loopback and link-local addresses (a receiver on your own network)")
    .option("--refuse-private-targets", "refuse them again (the default)")
    .action(async (opts: { allowPrivateTargets?: boolean; refusePrivateTargets?: boolean }) => {
      if (opts.allowPrivateTargets && opts.refusePrivateTargets) throw usageError("Say --allow-private-targets or --refuse-private-targets, not both.");
      const client = ctx.client();
      const show = (s: { allowPrivateWebhookTargets: boolean }) => (s.allowPrivateWebhookTargets ? "Webhooks may go to private network addresses." : "Webhooks to private network addresses are refused.");
      if (!opts.allowPrivateTargets && !opts.refusePrivateTargets) { const s = await client.notificationsSettingsGet({ signal: ctx.signal }); return ctx.out.result(s, show(s)); }
      const res = await client.notificationsSettingsUpdate({ body: { allowPrivateWebhookTargets: !!opts.allowPrivateTargets }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, show(res));
    });
  ctx.supportsDryRun(settings);
  helpAfter(settings, [`${nd} notify settings`, `${nd} notify settings --allow-private-targets`], [exitCodes.usage, exitCodes.forbidden], ["Without this, a webhook to a loopback, private (10.x, 172.16-31.x, 192.168.x), link-local or CGNAT address is refused when it is saved and again when it is sent, so a project admin cannot aim one at the server's internal services.", "Owner only; for a token, the `deploy` scope."].join("\n"));

  // ---- SMTP (the owner's)
  const ownerHelp = "Owner only; for a token, the `deploy` scope.";
  const smtp = notify.command("smtp").description("The SMTP settings email channels send through: show or change (owner only)")
    .option("--host <host>", "the mail server").option("--port <port>", "its port (465 for tls, 587 for starttls, 25 for none)")
    .option("--tls <mode>", "tls (encrypted from the start), starttls (upgraded after hello) or none (plain text)")
    .option("--user <name>", "sign in as this user").option("--no-user", "do not sign in")
    .option("--password-stdin", "read the password from standard input (it is never a flag)")
    .option("--from <address>", "the sender address of every email")
    .action(async (opts: Flags & { user?: string | false }) => {
      const client = ctx.client();
      const any = [opts.host, opts.port, opts.tls, opts.from].some((v) => v !== undefined) || opts.user !== undefined || opts.passwordStdin;
      const show = (s: { host: string; port: number; tls: string; username: string | null; passwordSet: boolean; from: string } | null) =>
        s ? `${s.host}:${s.port} (${s.tls}), ${s.username ? `signs in as ${s.username}${s.passwordSet ? " (password saved)" : ""}` : "no sign-in"}, from ${s.from}.` : `No SMTP settings. Set them: \`${nd} notify smtp --host mail.example.com --port 587 --tls starttls --user me --password-stdin --from basecamp@example.com\``;
      if (!any) { const r = await client.notificationsSmtpGet({ signal: ctx.signal }); return ctx.out.result(r, show(r.smtp)); }
      const before = (await client.notificationsSmtpGet({ signal: ctx.signal })).smtp;
      const host = opts.host ?? before?.host, from = opts.from ?? before?.from, tls = opts.tls ?? before?.tls;
      if (!host || !from || !tls) throw usageError("Saving the settings first needs --host, --tls and --from (and --port).", `For example \`${nd} notify smtp --host mail.example.com --port 587 --tls starttls --from basecamp@example.com\`.`);
      if (!["tls", "starttls", "none"].includes(tls)) throw usageError(`--tls must be tls, starttls or none, not "${tls}".`);
      const port = opts.port !== undefined ? Number(opts.port) : before?.port;
      if (!port || !Number.isInteger(port) || port < 1 || port > 65535) throw usageError(`--port must be a number from 1 to 65535${opts.port ? `, not "${opts.port}"` : ""}.`);
      const password = opts.passwordStdin ? await readStdin(ctx.io.stdin) : undefined;
      if (opts.passwordStdin && !password) throw usageError("Nothing was read from standard input for the password.");
      const username = opts.user === false ? null : (opts.user ?? before?.username ?? null);
      const res = await client.notificationsSmtpUpdate({ body: { host, port, tls: tls as "tls", from, username, ...(password && { password }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [show(res.smtp), `Check it works: \`${nd} notify smtp test\`.`].join("\n"));
    });
  ctx.supportsDryRun(smtp);
  helpAfter(smtp, [`${nd} notify smtp`, `printf '%s' "$PW" | ${nd} notify smtp --host mail.example.com --port 587 --tls starttls --user me --password-stdin --from basecamp@example.com`], [exitCodes.usage, exitCodes.forbidden, exitCodes.validation],
    ["With no flags it shows the settings. The password is saved encrypted and never shown again; leave --password-stdin out to keep it.", ownerHelp].join("\n"));

  const smtpTest = smtp.command("test").description("Send a test email through the saved settings")
    .option("--to <address>", "where to send it (default: your own address)")
    .action(async (_o: unknown, cmd: Command) => {
      const opts = cmd.opts<Flags>();
      const res = await ctx.client().notificationsSmtpTest({ body: { ...(opts.to && { to: opts.to }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      if (!res.ok) throw new CliError({ code: "operation_failed", message: `The test email to ${res.to} was not sent: ${res.error}`, hint: `Check the settings with \`${nd} notify smtp\`.`, exitCode: exitCodes.operationFailed });
      ctx.out.result(res, `A test email was sent to ${res.to}.`);
    });
  ctx.supportsDryRun(smtpTest);
  helpAfter(smtpTest, [`${nd} notify smtp test`, `${nd} notify smtp test --to me@example.com`], [exitCodes.forbidden, exitCodes.conflict, exitCodes.operationFailed], ownerHelp);

  const smtpRm = smtp.command("rm").description("Remove the SMTP settings (email channels stay but cannot send)")
    .action(async () => {
      const res = await ctx.client().notificationsSmtpDelete({ dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, "Removed the SMTP settings.");
    });
  ctx.supportsDryRun(smtpRm);
  helpAfter(smtpRm, `${nd} notify smtp rm`, [exitCodes.forbidden], ownerHelp);
}
