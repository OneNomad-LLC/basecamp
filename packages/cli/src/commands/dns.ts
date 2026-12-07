import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { dnsMinTtl, dnsProviderLabel, dnsProviders, dnsRecordTypes, type DnsConnection, type DnsCredentialsInput, type DnsNameservers, type DnsNameserversChange, type DnsNotSeen, type DnsRecord, type DnsRecordType, type DnsZoneCopyResult } from "@onenomad/schema/entities/dns";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import { isNomadApiError } from "@onenomad/sdk/errors";
import type { Command } from "commander";
import { askLine, canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// DNS connections (task 12.1): the account's links to DigitalOcean, Porkbun and Cloudflare, the owner's alone. A token never goes on the command line: it
// comes from standard input or a file, as `env set` takes a value.

interface Flags { refresh?: boolean; provider?: string; tokenStdin?: boolean; tokenFile?: string; rename?: string; yes?: boolean }

const who = "Needs the owner and, for a token, the `domains` scope.";
const zoneWord = (n: number): string => `${n} zone${n === 1 ? "" : "s"}`;

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text;
}

/** The credentials for a provider from standard input or a file: the token, or for Porkbun the API key on the first line and the secret key on the second. */
async function credentialsOf(ctx: Context, provider: string, opts: Flags): Promise<DnsCredentialsInput> {
  if (!dnsProviders.includes(provider as never)) throw usageError(`"${provider}" is not a DNS provider.`, `Use ${dnsProviders.join(", ")}.`);
  const porkbun = provider === "porkbun";
  const wayIn = `printf '%s' "$TOKEN" | ${nd} dns connect <name> --provider ${provider} --token-stdin`;
  if (!opts.tokenStdin && opts.tokenFile === undefined) {
    throw usageError(`The ${porkbun ? "keys are" : "token is"} read from standard input or a file, never from the command line: add --token-stdin or --token-file <path>.`, porkbun ? `Porkbun needs two: the API key on the first line and the secret key on the second.` : `For example \`${wayIn}\`.`);
  }
  let raw: string;
  if (opts.tokenFile !== undefined) {
    try { raw = readFileSync(resolve(ctx.cwd, opts.tokenFile), "utf8"); } catch { throw usageError(`Could not read "${opts.tokenFile}".`, "Check the path and that this user may read the file."); }
  } else {
    if (ctx.io.stdin.isTTY) ctx.out.info(`Reading the ${porkbun ? "keys" : "token"} from standard input. Type ${porkbun ? "them, one per line," : "it"} and press Ctrl-D (it is shown as you type; prefer \`${wayIn}\`).`);
    raw = await readStdin(ctx.io.stdin);
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const l of lines) ctx.out.hide(l);
  if (porkbun) {
    if (lines.length !== 2) throw usageError(`Porkbun needs two lines: the API key, then the secret key. ${lines.length === 0 ? "Nothing was read." : `${lines.length} were read.`}`);
    return { provider: "porkbun", apiKey: lines[0]!, secretKey: lines[1]! };
  }
  if (lines.length !== 1) throw usageError(`${dnsProviderLabel(provider)} needs one token. ${lines.length === 0 ? "Nothing was read." : `${lines.length} lines were read.`}`);
  return { provider: provider as "digitalocean" | "cloudflare", token: lines[0]! };
}

const zonesText = (c: Pick<DnsConnection, "zones">): string => (c.zones.length ? c.zones.map((z) => (z.servedElsewhere ? `${z.name} (served elsewhere)` : z.writable ? z.name : `${z.name} (read-only)`)).join(", ") : "none");
const notes = (c: Pick<DnsConnection, "zones">): string[] => [...new Set(c.zones.flatMap((z) => (z.note ? [z.note] : [])))];

// Moving a domain's DNS: what a copy did, where the nameservers are, and the y/N question asked before they are switched (no unless y is typed).
const hosts = (ns: readonly string[] | null): string => (ns === null ? "unknown" : ns.length ? ns.join(", ") : "none");
const yes = (answer: string): boolean => /^y(es)?$/i.test(answer);
const planLines = (p: DryRunPlan): string => [p.summary, ...p.warnings.map((w) => `  ${w}`)].join("\n");
const copyText = (r: DnsZoneCopyResult): string => [
  `Copied ${r.zone} from ${r.from.connection.name} to ${r.to.connection.name}${r.created ? " (made the zone there first)" : ""}: ${r.added} added, ${r.changed} changed, ${r.left} already there, ${r.skipped.length} skipped, ${r.converted.length} converted, ${r.failed} failed.`,
  ...r.converted.map((c) => `${c.type} ${c.name} -> ${c.value} became ${c.records.join(", ")}. ${c.note}`),
  ...r.results.filter((x) => !x.ok).map((x) => `${x.type} ${x.name} failed: ${x.error}`),
  ...r.skipped.map((s) => `Skipped ${s.text}: ${s.why}`),
].join("\n");
const switchedText = (r: DnsNameserversChange): string => (r.changed
  ? [`Set the nameservers of ${r.zone} at ${r.registrar.name} to ${r.nameservers.join(", ")}${r.to ? ` (${dnsProviderLabel(r.to.provider)}, ${r.to.connection.name})` : ""}; they were ${r.before.join(", ")}. Resolvers follow within hours, and some keep the old ones for up to two days.`,
    ...r.missing.map((m) => `Not at the new provider: ${m}`)].join("\n")
  : `${r.zone} already has these nameservers at ${r.registrar.name}; nothing was sent.`);
const copyFailed = (r: DnsZoneCopyResult, after: string): CliError => new CliError({ code: "operation_failed", message: `${r.failed} of ${r.results.length} records were not copied${after}.`, hint: `Fix what the provider refused and copy again: \`${nd} dns copy ${r.zone} --to ${r.to.connection.name}\`. Records already there are left alone.`, exitCode: exitCodes.operationFailed });

/** Asks before the nameservers are switched; with nobody to ask it needs --yes. Call before any request. */
function mustAsk(ctx: Context, opts: { yes?: boolean }, zone: string, command: string): boolean {
  if (opts.yes) return false;
  if (canPrompt(ctx)) return true;
  throw usageError(`This switches the nameservers of ${zone}, which changes where the domain is answered from, and there is no terminal to ask you, so it needs --yes.`, `Add --yes, or run \`${nd} ${command} --dry-run\` first to see the plan.`);
}

/** After a write the domain's nameservers do not serve: at a terminal, the switch is planned and the person asked (no unless y); elsewhere, how to switch. */
async function offerSwitch(ctx: Context, zone: string, n: DnsNotSeen | null): Promise<void> {
  if (!n) return;
  ctx.out.warn(n.message);
  if (!n.canSwitch) return;
  const command = `${nd} dns nameservers ${zone} --to ${n.connection.name}`;
  if (!canPrompt(ctx)) return ctx.out.info(`To switch them: \`${command}\` (add --dry-run to see the plan first).`);
  const body = { to: n.connection.name };
  let plan;
  try { plan = await ctx.client().dnsNameserversSet({ params: { zone }, body, dryRun: true, signal: ctx.signal }); } catch (e) {
    if (!isNomadApiError(e)) throw e;
    return ctx.out.warn(`They cannot be switched from here: ${e.message} ${e.hint}`);
  }
  if (!("dryRun" in plan)) return;
  ctx.out.info(planLines(plan));
  if (!yes(await askLine(ctx, `Switch the nameservers of ${zone} to ${dnsProviderLabel(n.provider)} (${n.connection.name})? [y/N]`))) return ctx.out.info(`Kept them as they are. Switch later with \`${command}\`.`);
  const res = await ctx.client().dnsNameserversSet({ params: { zone }, body, signal: ctx.signal });
  if (!("dryRun" in res)) ctx.out.info(switchedText(res));
}

/** The reason a move would stop at the nameservers, found before anything is copied. */
function moveRefusal(s: DnsNameservers): CliError | null {
  const conflictError = (message: string, hint: string) => new CliError({ code: "conflict", message, hint, exitCode: exitCodes.conflict });
  if (!s.registrar) return conflictError(`No connected registrar lists ${s.zone}, so Basecamp cannot switch its nameservers.`, `Copy the zone with \`${nd} dns copy ${s.zone} --to <connection>\` and set the nameservers where the domain is registered.`);
  if (s.registrar.error) return conflictError(`${s.registrar.connection.name} could not be asked about ${s.zone}: ${s.registrar.error}`, "Fix that connection and try again; nothing was copied.");
  if (s.registrar.dnssec) return conflictError(`DNSSEC is on for ${s.zone} at ${s.registrar.connection.name}, so new nameservers would make validating resolvers refuse the whole domain.`, "Turn DNSSEC off at the registrar first (remove the DS records), wait a day, then move.");
  return null;
}

export default function register(program: Command, ctx: Context): void {
  const dns = program.command("dns").description("DNS: connect DigitalOcean, Porkbun or Cloudflare so the zones can be managed from here (optional)");

  const connect = dns.command("connect").description("Connect a DNS provider with an API token")
    .argument("<name>", "a name for the connection, unique in the account")
    .requiredOption("--provider <provider>", dnsProviders.join(", "))
    .option("--token-stdin", "read the token from standard input (Porkbun: the API key on the first line, the secret key on the second)")
    .option("--token-file <path>", "read the token from this file instead")
    .action(async (name: string, opts: Flags) => {
      const credentials = await credentialsOf(ctx, opts.provider!, opts);
      const res = await ctx.client().dnsConnectionsCreate({ body: { name, credentials }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Connected ${dnsProviderLabel(res.provider)} as ${res.name}: ${zoneWord(res.zones.length)} (${zonesText(res)}).`, ...notes(res)].join("\n"));
    });
  ctx.supportsDryRun(connect);
  helpAfter(connect, [
    `printf '%s' "$DO_TOKEN" | ${nd} dns connect droplet --provider digitalocean --token-stdin`,
    `printf '%s\\n%s' "$PORKBUN_KEY" "$PORKBUN_SECRET" | ${nd} dns connect porkbun --provider porkbun --token-stdin`,
    `${nd} dns connect cf --provider cloudflare --token-file ./cloudflare-token.txt --dry-run`,
  ], [exitCodes.usage, exitCodes.forbidden, exitCodes.validation, exitCodes.conflict], [
    "The token is checked with the provider first and stored encrypted; it is never shown again. A refused token is answered with the provider's reason.",
    `Tokens: DigitalOcean, a personal access token with read and write on domains. Cloudflare, an API token with Zone: Read and DNS: Edit. Porkbun, an API key and secret, with API Access switched on for the account or for each domain (a domain without it is listed as read-only). Porkbun keeps TTLs at ${dnsMinTtl.porkbun} seconds or more.`,
    "Basecamp only calls the provider's API; it never answers DNS. A zone can be in one connection only.",
    who,
  ].join("\n"));

  const list = dns.command("connections").description("List the DNS connections and the zones each reached when last checked")
    .action(async () => {
      const res = await ctx.client().dnsConnectionsList({ signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No DNS connections. Connect one: \`printf '%s' "$TOKEN" | ${nd} dns connect <name> --provider cloudflare --token-stdin\``);
      ctx.out.result(res, renderTable(["NAME", "PROVIDER", "ZONES", "STATE"], res.items.map((c) => [c.name, dnsProviderLabel(c.provider), zonesText(c), c.lastError ?? "ok"]), ctx.out.style));
    });
  helpAfter(list, [`${nd} dns connections`, `${nd} dns connections --json`], [exitCodes.forbidden], `Tokens are never shown. STATE is the last check's failure, or ok. ${who}`);

  const zones = dns.command("zones").description("List the zones of every connection, as each reached them when last checked")
    .option("--refresh", "ask every provider now and keep what it says")
    .action(async (opts: Flags) => {
      const res = await ctx.client().dnsZonesList({ ...(opts.refresh && { query: { refresh: true } }), signal: ctx.signal });
      const lines = res.problems.map((p) => `${p.connection}: ${p.error}`);
      if (res.items.length === 0) return ctx.out.result(res, ["No zones.", ...lines].join("\n"));
      ctx.out.result(res, [renderTable(["ZONE", "PROVIDER", "CONNECTION", "ACCESS"], res.items.map((z) => [z.name, dnsProviderLabel(z.provider), z.connection.name, z.servedElsewhere ? `served elsewhere (${z.servedElsewhere})` : z.writable ? "read and write" : "read only"]), ctx.out.style), ...lines].join("\n"));
    });
  helpAfter(zones, [`${nd} dns zones`, `${nd} dns zones --refresh`], [exitCodes.forbidden], `The list is what each connection reached when it was last checked (connect, test, a new token, or --refresh). A connection whose last check failed or that cannot be asked is named below the table, and its zones are not listed. ${who}`);

  const test = dns.command("test").description("Check a connection's token with its provider now and list its zones")
    .argument("<name>", "the connection's name or id")
    .action(async (name: string) => {
      const res = await ctx.client().dnsConnectionsTest({ params: { connection: name }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      if (!res.ok) throw new CliError({ code: "operation_failed", message: `The connection ${name} did not pass: ${res.error}`, hint: `Replace the token with \`${nd} dns update ${name} --token-stdin\`.`, exitCode: exitCodes.operationFailed });
      ctx.out.result(res, [`${name} works: ${zoneWord(res.zones.length)} (${zonesText(res)}).`, ...notes(res)].join("\n"));
    });
  ctx.supportsDryRun(test);
  helpAfter(test, [`${nd} dns test droplet`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.operationFailed], who);

  const update = dns.command("update").description("Rename a connection or replace its token")
    .argument("<name>", "the connection's name or id")
    .option("--rename <name>", "a new name")
    .option("--token-stdin", "read the new token from standard input (Porkbun: the API key, then the secret key)")
    .option("--token-file <path>", "read the new token from this file")
    .action(async (name: string, opts: Flags) => {
      const newToken = opts.tokenStdin || opts.tokenFile !== undefined;
      if (!opts.rename && !newToken) throw usageError("Say what to change: --rename, or --token-stdin or --token-file for a new token.");
      // A new token must say which provider it is for, and the connection knows.
      const current = newToken ? (await ctx.client().dnsConnectionsList({ signal: ctx.signal })).items.find((c) => c.id === name || c.name === name) : undefined;
      if (newToken && !current) throw new CliError({ code: "not_found", message: `There is no DNS connection ${name}.`, hint: `List them with \`${nd} dns connections\`.`, exitCode: exitCodes.notFound });
      const credentials = current ? await credentialsOf(ctx, current.provider, opts) : undefined;
      const res = await ctx.client().dnsConnectionsUpdate({ params: { connection: name }, body: { ...(opts.rename && { name: opts.rename }), ...(credentials && { credentials }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.name}: ${dnsProviderLabel(res.provider)}, ${zoneWord(res.zones.length)} (${zonesText(res)}).`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} dns update droplet --rename main-do`, `printf '%s' "$NEW_TOKEN" | ${nd} dns update droplet --token-stdin`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], `A new token is checked first and must be for the same provider. ${who}`);

  const disconnect = dns.command("disconnect").description("Disconnect a provider: forget its token (every record stays at the provider)")
    .argument("<name>", "the connection's name or id")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      if (ctx.dryRun) return ctx.out.plan(await ctx.client().dnsConnectionsDelete({ params: { connection: name }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the DNS connection ${name}`, command: `dns disconnect ${name}` })) await confirmByName(ctx, { prompt: `Disconnect ${name}? Type its name to confirm:`, accept: [name] });
      ctx.out.result(await ctx.client().dnsConnectionsDelete({ params: { connection: name }, signal: ctx.signal }), `Disconnected ${name}. Its records are still at the provider.`);
    });
  ctx.supportsDryRun(disconnect);
  helpAfter(disconnect, [`${nd} dns disconnect droplet --yes`, `${nd} dns disconnect droplet --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], `Basecamp changes nothing at the provider. ${who}`);

  // Records (task 12.2). `update` is the connection's, so a record is changed with `change`.
  const fields = (c: Command): Command => c
    .option("--ttl <seconds>", "seconds, or `auto` to let the provider choose")
    .option("--priority <n>", "MX and SRV only");
  const ttlOf = (v: string | undefined): number | null | undefined => {
    if (v === undefined) return undefined;
    if (v === "auto") return null;
    if (!/^\d+$/.test(v)) throw usageError(`--ttl is a number of seconds or \`auto\`, not "${v}".`);
    return Number(v);
  };
  const typeOf = (v: string): DnsRecordType => {
    const t = v.toUpperCase();
    const known = dnsRecordTypes.find((x) => x === t);
    if (!known) throw usageError(`"${v}" is not a record type.`, `Use ${dnsRecordTypes.join(", ")}.`);
    return known;
  };
  const priorityOf = (v: string | undefined): number | undefined => {
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw usageError(`--priority is a whole number, not "${v}".`);
    return Number(v);
  };
  /** The ttl and priority the caller gave, as the body has them: `auto` is null, and one left out is left out. */
  const timing = (opts: { ttl?: string; priority?: string }): { ttl?: number | null; priority?: number } => {
    const ttl = ttlOf(opts.ttl);
    const priority = priorityOf(opts.priority);
    return { ...(ttl !== undefined && { ttl }), ...(priority !== undefined && { priority }) };
  };
  const shorten = (v: string): string => (v.length > 60 ? `${v.slice(0, 59)}…` : v);
  const recordLine = (r: DnsRecord): string => `${r.type} ${r.name} -> ${shorten(r.value)}${r.priority === null ? "" : ` (priority ${r.priority})`}, TTL ${r.ttl ?? "auto"}, id ${r.id}`;
  const recordFlags = "Name is relative to the zone: `@` for the apex, `www`, `*`. A hostname value has no trailing dot. The value is checked here first and then applied at the provider at once.";
  const notSeenHelp = "When other nameservers answer for the zone, the change is not seen until they move: at a terminal you are asked whether to switch them to the zone's provider (no unless you type y); elsewhere the command to switch is printed.";

  const records = dns.command("records").description("List a zone's DNS records, read from the provider now")
    .argument("<zone>", "the zone's name, for example example.com (see `dns zones`)")
    .action(async (zone: string) => {
      const res = await ctx.client().dnsRecordsList({ params: { zone }, signal: ctx.signal });
      ctx.out.result(res, [renderTable(["ID", "NAME", "TYPE", "VALUE", "TTL", "PRIO", "USED BY", "EDIT"], res.items.map((r) => [r.id, r.name, r.type, shorten(r.value), r.ttl === null ? "auto" : String(r.ttl), r.priority === null ? "" : String(r.priority), r.usedBy ? `${r.usedBy.app.name} (${r.usedBy.project.name})` : "", r.editable ? "yes" : "read only"]), ctx.out.style), ...(res.zone.writable ? (res.zone.servedElsewhere && res.zone.note ? [res.zone.note] : []) : [`${zone} is read only: ${res.zone.note ?? "the provider does not let this token change it."}`])].join("\n"));
    });
  helpAfter(records, [`${nd} dns records example.com`, `${nd} dns records example.com --json`], [exitCodes.forbidden, exitCodes.notFound], `USED BY is the app domain Basecamp serves on that name. The apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and ALIAS (Porkbun's) are read only. ${who}`);

  const add = fields(dns.command("add").description("Add a DNS record to a zone")
    .argument("<zone>", "the zone's name").argument("<name>", "relative to the zone: @, www, *").argument("<type>", "A, AAAA, CNAME, MX, TXT, CAA, SRV, NS, or ALIAS (Porkbun only)").argument("<value>", "the record's value"))
    .action(async (zone: string, name: string, type: string, value: string, opts: Flags & { ttl?: string; priority?: string }) => {
      const res = await ctx.client().dnsRecordsAdd({ params: { zone }, body: { name, type: typeOf(type), value, ...timing(opts) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Added ${recordLine(res)}.`);
      await offerSwitch(ctx, zone, res.notSeen);
    });
  ctx.supportsDryRun(add);
  helpAfter(add, [`${nd} dns add example.com www A 203.0.113.10`, `${nd} dns add example.com @ MX mail.example.com --priority 10 --ttl 3600`, `${nd} dns add example.com _dmarc TXT "v=DMARC1; p=none" --dry-run`, `${nd} dns add example.com @ ALIAS site.example.net`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], `${recordFlags} A CNAME cannot sit beside another record of its name. An ALIAS (Porkbun only) points a name, the apex included, at a hostname; no A, AAAA, CNAME or second ALIAS can sit beside it. ${notSeenHelp} ${who}`);

  const change = fields(dns.command("change").description("Change a DNS record (fields left out keep their value)")
    .argument("<zone>", "the zone's name").argument("<record>", "the record's id, from `dns records`")
    .option("--name <name>", "a new name").option("--type <type>", "a new type").option("--value <value>", "a new value"))
    .action(async (zone: string, record: string, opts: Flags & { ttl?: string; priority?: string; name?: string; type?: string; value?: string }) => {
      const body = { ...(opts.name !== undefined && { name: opts.name }), ...(opts.type !== undefined && { type: typeOf(opts.type) }), ...(opts.value !== undefined && { value: opts.value }), ...timing(opts) };
      if (Object.keys(body).length === 0) throw usageError("Say what to change: --name, --type, --value, --ttl or --priority.");
      const res = await ctx.client().dnsRecordsUpdate({ params: { zone, record }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Changed to ${recordLine(res)}.`);
      await offerSwitch(ctx, zone, res.notSeen);
    });
  ctx.supportsDryRun(change);
  helpAfter(change, [`${nd} dns change example.com 1001 --value 203.0.113.11`, `${nd} dns change example.com 1001 --ttl 300 --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], `${recordFlags} The apex NS and SOA cannot be changed. ${notSeenHelp} ${who}`);

  const remove = dns.command("remove").description("Delete a DNS record at the provider")
    .argument("<zone>", "the zone's name").argument("<record>", "the record's id, from `dns records`")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (zone: string, record: string, opts: Flags) => {
      if (ctx.dryRun) return ctx.out.plan(await ctx.client().dnsRecordsRemove({ params: { zone, record }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the DNS record ${record} of ${zone}`, command: `dns remove ${zone} ${record}` })) await confirmByName(ctx, { prompt: `Delete record ${record} of ${zone}? Type the zone's name to confirm:`, accept: [zone] });
      ctx.out.result(await ctx.client().dnsRecordsRemove({ params: { zone, record }, signal: ctx.signal }), `Deleted record ${record} from ${zone}.`);
    });
  ctx.supportsDryRun(remove);
  helpAfter(remove, [`${nd} dns remove example.com 1001 --yes`, `${nd} dns remove example.com 1001 --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], `The plan names the app domain that uses the name, if one does. The apex NS and SOA cannot be deleted. ${who}`);

  // Zone import (task 12.4)
  const importZone = dns.command("import").description("Import a BIND zone file (a Vercel, Cloudflare or other export) into a managed zone")
    .argument("<zone>", "the zone's name, for example example.com").argument("<file>", "the zone file, or - to read standard input")
    .action(async (zone: string, file: string) => {
      let zoneFile: string;
      if (file === "-") zoneFile = await readStdin(ctx.io.stdin);
      else { try { zoneFile = readFileSync(resolve(ctx.cwd, file), "utf8"); } catch { throw usageError(`Could not read "${file}".`, "Check the path and that this user may read the file."); } }
      const res = await ctx.client().dnsZoneImport({ params: { zone }, body: { zoneFile }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const failed = res.results.filter((r) => !r.ok);
      ctx.out.result(res, [`Imported into ${zone}: ${res.added} added, ${res.changed} changed, ${res.left} already there, ${res.skipped.length} skipped, ${res.failed} failed.`,
        ...failed.map((r) => `Line ${r.line} (${r.type} ${r.name}) failed: ${r.error}`), ...res.skipped.map((s) => `Line ${s.line} skipped: ${s.why}`)].join("\n"));
      if (failed.length) throw new CliError({ code: "operation_failed", message: `${failed.length} of ${res.results.length} records were not imported.`, hint: "Fix what the provider refused and run the same import again: records already in place are left alone.", exitCode: exitCodes.operationFailed });
      await offerSwitch(ctx, zone, res.notSeen);
    });
  ctx.supportsDryRun(importZone);
  helpAfter(importZone, [`${nd} dns import example.com ./example.com.zone --dry-run`, `${nd} dns import example.com ./example.com.zone`, `cat export.txt | ${nd} dns import example.com -`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict, exitCodes.operationFailed], [
      "Read the plan first with --dry-run: it lists what would be added, changed (one A, AAAA, CNAME or ALIAS value for another) and left alone, and the skipped lines (the apex SOA and NS, unsupported types, and an ALIAS anywhere but Porkbun or one that clashes with the zone).",
      "Every record is checked before anything is sent, against the zone as it will be after the import; a bad line is refused with its line number and nothing is imported. TTLs below the provider's lowest are raised to it.",
      "Applied record by record: a provider failure on one is reported (exit code operation failed) and the rest go on. Every change is an audit event.",
      notSeenHelp,
      who,
    ].join("\n"));

  const exportZone = dns.command("export").description("Export a zone's records as a BIND zone file, read from the provider now")
    .argument("<zone>", "the zone's name, for example example.com")
    .option("--output <file>", "write the zone file here instead of printing it")
    .action(async (zone: string, opts: { output?: string }) => {
      const res = await ctx.client().dnsZoneExport({ params: { zone }, signal: ctx.signal });
      if (opts.output === undefined) return ctx.out.result(res, res.zoneFile);
      try { writeFileSync(resolve(ctx.cwd, opts.output), res.zoneFile); } catch { throw usageError(`Could not write "${opts.output}".`, "Check the path and that this user may write there."); }
      ctx.out.result(res, `Wrote ${res.records} record${res.records === 1 ? "" : "s"} of ${res.zone} to ${opts.output}.`);
    });
  helpAfter(exportZone, [`${nd} dns export example.com`, `${nd} dns export example.com --output ./example.com.zone`, `${nd} dns export example.com --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], [
      "Every record the provider lists is written, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. A record whose TTL the provider chooses takes the file's $TTL.",
      `\`${nd} dns import\` reads the file back: into another zone, its editable records come back as they were.`,
      who,
    ].join("\n"));

  // Moving a domain's DNS

  const zoneCreate = zones.command("create").description("Make an empty zone at a DigitalOcean connection")
    .argument("<zone>", "the domain, for example example.com")
    .requiredOption("--connection <name>", "the connection to make it at, by name or id")
    .action(async (zone: string, opts: { connection: string }) => {
      const res = await ctx.client().dnsZonesCreate({ params: { connection: opts.connection }, body: { name: zone }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Made the zone ${res.name} at ${dnsProviderLabel(res.provider)} (${res.connection.name}).${res.servedElsewhere ? ` It answers nothing until the nameservers point there: ${res.servedElsewhere} answer for it now. Copy the records with \`${nd} dns copy ${res.name} --to ${res.connection.name}\`.` : ""}`);
    });
  ctx.supportsDryRun(zoneCreate);
  helpAfter(zoneCreate, [`${nd} dns zones create example.com --connection droplet --dry-run`, `${nd} dns zones create example.com --connection droplet`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    `DigitalOcean only: a Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here. \`dns copy\` and \`dns move\` make the zone themselves when needed. ${who}`);

  const copyZone = dns.command("copy").description("Copy a zone's records to another connection, making the zone there first when needed")
    .argument("<zone>", "the zone's name, for example example.com")
    .requiredOption("--to <connection>", "the connection to copy into")
    .option("--from <connection>", "the connection to copy from (default: the one whose provider answers for the zone now; name one that does not answer to copy its records anyway)")
    .action(async (zone: string, opts: { to: string; from?: string }) => {
      const res = await ctx.client().dnsZoneCopy({ params: { zone }, body: { to: opts.to, ...(opts.from !== undefined && { from: opts.from }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, copyText(res));
      if (res.failed) throw copyFailed(res, "");
      await offerSwitch(ctx, zone, res.notSeen);
    });
  ctx.supportsDryRun(copyZone);
  helpAfter(copyZone, [`${nd} dns copy example.com --to droplet --dry-run`, `${nd} dns copy example.com --to droplet --from porkbun`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict, exitCodes.operationFailed], [
      "Records are added, changed or left alone at the target, never deleted. The apex NS and SOA (each provider keeps its own), types Basecamp does not copy, and records the target refuses are skipped with the reason.",
      "An ALIAS is copied as it is into Porkbun. For another target it (or Cloudflare's CNAME at the apex) is resolved now to the A and AAAA records it answers with: those do not follow later changes to the target's addresses. A record Cloudflare proxied is copied with its address.",
      "Without --from, a zone that only a provider not answering for it has is refused: its records are not the live ones. Connect the provider that answers and copy from it, or name the source with --from.",
      "The copy is not seen until the domain's nameservers point to the target: `dns move` copies and switches in one go.",
      who,
    ].join("\n"));

  const nameservers = dns.command("nameservers").description("Show a domain's nameservers at its registrar and the ones answering, or switch them")
    .argument("<zone>", "the zone's name, for example example.com")
    .option("--to <connection>", "switch them to this connection's provider (it must have the zone)")
    .option("--set <names>", "switch them to these nameservers, comma-separated")
    .option("--force", "switch even when the new provider lacks records that answer now, or what answers now is not a connected provider's (read the plan first)")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (zone: string, opts: { to?: string; set?: string; yes?: boolean; force?: boolean }) => {
      if (opts.to !== undefined && opts.set !== undefined) throw usageError("Give --to or --set, not both.");
      if (opts.to === undefined && opts.set === undefined) {
        const s = await ctx.client().dnsNameserversGet({ params: { zone }, signal: ctx.signal });
        const reg = s.registrar ? `At the registrar, ${dnsProviderLabel(s.registrar.provider)} (${s.registrar.connection.name}): ${s.registrar.error ?? `${hosts(s.registrar.nameservers)}; DNSSEC ${s.registrar.dnssec ? "on" : "off"}`}.` : `No connected registrar lists ${zone}, so its nameservers are set where it is registered.`;
        return ctx.out.result(s, [reg, `Answering now: ${hosts(s.answering)}.`, renderTable(["CONNECTION", "PROVIDER", "ZONE", "NAMESERVERS", "ANSWERING"], s.providers.map((p) => [p.connection.name, dnsProviderLabel(p.provider), p.holdsZone ? "has it" : "no", p.error ?? hosts(p.nameservers), p.answering ? "yes" : ""]), ctx.out.style)].join("\n"));
      }
      const body = { ...(opts.to !== undefined ? { to: opts.to } : { nameservers: opts.set!.split(",").map((n) => n.trim()).filter(Boolean) }), ...(opts.force && { force: true }) };
      const command = `dns nameservers ${zone} ${opts.to !== undefined ? `--to ${opts.to}` : `--set ${opts.set}`}`;
      const ask = !ctx.dryRun && mustAsk(ctx, opts, zone, command);
      const plan = ctx.dryRun || ask ? await ctx.client().dnsNameserversSet({ params: { zone }, body, dryRun: true, signal: ctx.signal }) : null;
      if (plan && "dryRun" in plan) {
        if (ctx.dryRun) return ctx.out.plan(plan);
        ctx.out.info(planLines(plan));
        if (plan.wouldDo.length && !yes(await askLine(ctx, `Switch the nameservers of ${zone}? [y/N]`))) return ctx.out.info("Kept them as they are; nothing was changed.");
      }
      const res = await ctx.client().dnsNameserversSet({ params: { zone }, body, signal: ctx.signal });
      if (!("dryRun" in res)) ctx.out.result(res, switchedText(res));
    });
  ctx.supportsDryRun(nameservers);
  helpAfter(nameservers, [`${nd} dns nameservers example.com`, `${nd} dns nameservers example.com --to droplet --dry-run`, `${nd} dns nameservers example.com --set ns1.example.net,ns2.example.net --yes`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], [
      "Nameservers are switched at the registrar: a connected Porkbun that lists the domain. Refused when the target does not have the zone (copy it first), when DNSSEC is on at the registry (turn it off first), and when no connected registrar lists the domain. Also refused, unless --force, when the target lacks records that answer now (copy them first) or the nameservers answering now are not a connected provider's, so Basecamp cannot check what they serve.",
      "The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours; some keep the old nameservers for up to two days, so leave the old zone as it is until then.",
      who,
    ].join("\n"));

  const move = dns.command("move").description("Move a domain's DNS to another connection: copy the zone there, then switch the nameservers")
    .argument("<zone>", "the zone's name, for example example.com")
    .requiredOption("--to <connection>", "the connection to move to")
    .option("--from <connection>", "the connection to copy from (default: the one whose provider answers for the zone now; name one that does not answer to copy its records anyway)")
    .option("--yes", "switch without asking (with no terminal it never asks)")
    .option("--force", "switch even when the target lacks records that answer now (read the plan first)")
    .action(async (zone: string, opts: { to: string; from?: string; yes?: boolean; force?: boolean }) => {
      const client = ctx.client();
      const ask = !ctx.dryRun && mustAsk(ctx, opts, zone, `dns move ${zone} --to ${opts.to}`);
      const params = { zone };
      const copyBody = { to: opts.to, ...(opts.from !== undefined && { from: opts.from }) };
      const nsBody = { to: opts.to, ...(opts.force && { force: true }) };
      const before = await client.dnsNameserversGet({ params, signal: ctx.signal });
      const refusal = moveRefusal(before);
      if (refusal) throw refusal;
      const target = before.providers.find((p) => p.connection.name === opts.to || p.connection.id === opts.to);

      if (ctx.dryRun) {
        const copy = await client.dnsZoneCopy({ params, body: copyBody, dryRun: true, signal: ctx.signal });
        // Until the copy has made the zone at the target, the server cannot plan the switch, so it is said from the nameservers read above.
        const ns = target?.holdsZone ? await client.dnsNameserversSet({ params, body: nsBody, dryRun: true, signal: ctx.signal })
          : { dryRun: true as const, summary: `Then would set the nameservers of ${zone} at ${before.registrar!.connection.name} from ${hosts(before.registrar!.nameservers)} to ${hosts(target?.nameservers ?? [])}.`, wouldDo: [{ action: "set nameservers", target: zone }], warnings: [] };
        if (ctx.out.json) return ctx.out.result({ dryRun: true, copy, nameservers: ns });
        if ("dryRun" in copy) ctx.out.plan(copy);
        if ("dryRun" in ns) ctx.out.result(ns, planLines(ns));
        return;
      }

      const copied = await client.dnsZoneCopy({ params, body: copyBody, signal: ctx.signal });
      if ("dryRun" in copied) return;
      ctx.out.info(copyText(copied));
      if (copied.failed) throw copyFailed(copied, ", so the nameservers were left as they are");
      ctx.out.info([`${copied.to.connection.name} will answer for ${zone} with:`, ...copied.results.filter((r) => r.ok).map((r) => `  ${r.type} ${r.name} -> ${r.value}`)].join("\n"));
      if (ask) {
        const plan = await client.dnsNameserversSet({ params, body: nsBody, dryRun: true, signal: ctx.signal });
        if ("dryRun" in plan) ctx.out.info(planLines(plan));
        if (!yes(await askLine(ctx, `Switch the nameservers of ${zone} to ${dnsProviderLabel(copied.to.provider)} (${copied.to.connection.name})? [y/N]`))) {
          return ctx.out.result({ copy: copied, nameservers: null }, `Copied; the nameservers were kept as they are. Switch later with \`${nd} dns nameservers ${zone} --to ${copied.to.connection.name}\`.`);
        }
      }
      const set = await client.dnsNameserversSet({ params, body: nsBody, signal: ctx.signal });
      if (!("dryRun" in set)) ctx.out.result({ copy: copied, nameservers: set }, switchedText(set));
    });
  ctx.supportsDryRun(move);
  helpAfter(move, [`${nd} dns move example.com --to droplet --dry-run`, `${nd} dns move example.com --to droplet`, `${nd} dns move example.com --to droplet --yes`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict, exitCodes.operationFailed], [
      "Copies the zone to the target (making it there when needed, as `dns copy` does), lists what the target will answer with and what it lacks, asks, then switches the nameservers at the registrar (as `dns nameservers --to`).",
      "Stops before copying anything when no connected registrar lists the domain, DNSSEC is on there, or only a provider that does not answer has the zone (its records are not the live ones). Stops before switching when a record could not be copied, or when the target lacks a record that answers now (--force switches anyway). --dry-run shows the whole plan and changes nothing.",
      "The old zone is left as it is: keep it for two days while resolvers follow the change.",
      who,
    ].join("\n"));
}
