import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { dnsMinTtl, dnsProviderNames, dnsProviders, type DnsConnection, type DnsCredentialsInput } from "@onenomad/schema/entities/dns";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// DNS connections (task 12.1): the account's links to DigitalOcean, Porkbun and Cloudflare, the owner's alone. A token never goes on the command line: it
// comes from standard input or a file, as `env set` takes a value.

interface Flags { provider?: string; tokenStdin?: boolean; tokenFile?: string; rename?: string; yes?: boolean }

const who = "Needs the owner and, for a token, the `domains` scope.";
const nameOf = (provider: string): string => dnsProviderNames[provider as keyof typeof dnsProviderNames] ?? provider;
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
  if (lines.length !== 1) throw usageError(`${nameOf(provider)} needs one token. ${lines.length === 0 ? "Nothing was read." : `${lines.length} lines were read.`}`);
  return { provider: provider as "digitalocean" | "cloudflare", token: lines[0]! };
}

const zonesText = (c: Pick<DnsConnection, "zones">): string => (c.zones.length ? c.zones.map((z) => (z.writable ? z.name : `${z.name} (read-only)`)).join(", ") : "none");
const notes = (c: Pick<DnsConnection, "zones">): string[] => [...new Set(c.zones.flatMap((z) => (z.note ? [z.note] : [])))];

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
      ctx.out.result(res, [`Connected ${nameOf(res.provider)} as ${res.name}: ${zoneWord(res.zones.length)} (${zonesText(res)}).`, ...notes(res)].join("\n"));
    });
  ctx.supportsDryRun(connect);
  helpAfter(connect, [
    `printf '%s' "$DO_TOKEN" | ${nd} dns connect droplet --provider digitalocean --token-stdin`,
    `printf '%s\\n%s' "$PORKBUN_KEY" "$PORKBUN_SECRET" | ${nd} dns connect porkbun --provider porkbun --token-stdin`,
    `${nd} dns connect cf --provider cloudflare --token-file ./cloudflare-token.txt --dry-run`,
  ], [exitCodes.usage, exitCodes.forbidden, exitCodes.validation, exitCodes.conflict], [
    "The token is checked with the provider first and stored encrypted; it is never shown again. A refused token is answered with the provider's reason.",
    `Tokens: DigitalOcean, a personal access token with read and write on domains. Cloudflare, an API token with Zone: Read and DNS: Edit. Porkbun, an API key and secret, with API Access switched on for each domain (a domain without it is listed as read-only). Porkbun keeps TTLs at ${dnsMinTtl.porkbun} seconds or more.`,
    "Basecamp only calls the provider's API; it never answers DNS. A zone can be in one connection only.",
    who,
  ].join("\n"));

  const list = dns.command("connections").description("List the DNS connections and the zones each reached when last checked")
    .action(async () => {
      const res = await ctx.client().dnsConnectionsList({ signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No DNS connections. Connect one: \`printf '%s' "$TOKEN" | ${nd} dns connect <name> --provider cloudflare --token-stdin\``);
      ctx.out.result(res, renderTable(["NAME", "PROVIDER", "ZONES", "STATE"], res.items.map((c) => [c.name, nameOf(c.provider), zonesText(c), c.lastError ?? "ok"]), ctx.out.style));
    });
  helpAfter(list, [`${nd} dns connections`, `${nd} dns connections --json`], [exitCodes.forbidden], `Tokens are never shown. STATE is the last check's failure, or ok. ${who}`);

  const zones = dns.command("zones").description("List the zones of every connection, asking each provider now")
    .action(async () => {
      const res = await ctx.client().dnsZonesList({ signal: ctx.signal });
      const lines = res.problems.map((p) => `${p.connection}: ${p.error}`);
      if (res.items.length === 0) return ctx.out.result(res, ["No zones.", ...lines].join("\n"));
      ctx.out.result(res, [renderTable(["ZONE", "PROVIDER", "CONNECTION", "ACCESS"], res.items.map((z) => [z.name, nameOf(z.provider), z.connection.name, z.writable ? "read and write" : "read only"]), ctx.out.style), ...lines].join("\n"));
    });
  helpAfter(zones, [`${nd} dns zones`], [exitCodes.forbidden], `A connection whose provider cannot be asked is named below the table. ${who}`);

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
      ctx.out.result(res, `${res.name}: ${nameOf(res.provider)}, ${zoneWord(res.zones.length)} (${zonesText(res)}).`);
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
}
