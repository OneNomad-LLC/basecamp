import { datadogSites, drainFormats, drainKinds, drainLimits, drainSources, unverifiedNoteFor, type Drain, type DrainDestinationInput } from "@onenomad/schema/entities/drain";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";

// Log drains (task 10.8): where an account's runtime, build and request logs are sent on. The owner and the admins manage them.

interface Flags {
  type?: string; url?: string; format?: string; header?: string[]; site?: string; dataset?: string; host?: string; port?: string; keyStdin?: boolean;
  projects?: string; sources?: string; environments?: string; rename?: string; enable?: boolean; disable?: boolean; yes?: boolean;
}

const who = `Needs the owner or a project admin (an admin works only with drains set for their projects) and, for a token, the \`deploy\` scope.`;
const csv = (raw: string): string[] => raw.split(",").map((s) => s.trim()).filter((s) => s !== "");

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text.replace(/\r?\n$/, "");
}

function oneOf<T extends string>(what: string, raw: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(raw)) throw usageError(`"${raw}" is not ${what}.`, `Use ${allowed.join(", ")}.`);
  return raw as T;
}
function listOf<T extends string>(what: string, raw: string, allowed: readonly T[]): T[] {
  return csv(raw).map((v) => oneOf(what, v, allowed));
}

function headersOf(raw: string[] | undefined): Record<string, string> | undefined {
  if (!raw?.length) return undefined;
  return Object.fromEntries(raw.map((h) => {
    const at = h.indexOf(":");
    if (at < 1) throw usageError(`"${h.split(":")[0]}" is not a header: write it as "Name: value".`);
    return [h.slice(0, at).trim(), h.slice(at + 1).trim()];
  }));
}

/** The destination the flags describe: the key of a preset comes from standard input, so it stays out of the shell history and the process list. */
async function destinationOf(opts: Flags, ctx: Context): Promise<DrainDestinationInput> {
  const type = oneOf("a drain type", opts.type!, drainKinds);
  const key = async (what: string): Promise<string> => {
    if (!opts.keyStdin) throw usageError(`${what} is read from standard input: add --key-stdin and pipe it in.`, `For example \`printf '%s' "$KEY" | ${nd} drains add ${type} --type ${type} ... --key-stdin\`.`);
    const k = await readStdin(ctx.io.stdin);
    if (!k) throw usageError(`Nothing was read from standard input for ${what}.`);
    return k;
  };
  const need = (v: string | undefined, flag: string): string => { if (!v) throw usageError(`A ${type} drain needs ${flag}.`); return v; };
  switch (type) {
    case "https": return { kind: "https", url: need(opts.url, "--url <https address>"), format: oneOf("a format", opts.format ?? "ndjson", drainFormats), ...(headersOf(opts.header) && { headers: headersOf(opts.header)! }) };
    case "datadog": return { kind: "datadog", site: oneOf("a Datadog site", need(opts.site, `--site <${datadogSites.join("|")}>`), datadogSites), apiKey: await key("the Datadog API key") };
    case "axiom": return { kind: "axiom", dataset: need(opts.dataset, "--dataset <name>"), token: await key("the Axiom token"), ...(opts.host && { host: opts.host }) };
    case "betterstack": return { kind: "betterstack", host: need(opts.host, "--host <ingesting host>"), token: await key("the Better Stack source token") };
    case "syslog": return { kind: "syslog", host: need(opts.host, "--host <host>"), port: portOf(opts.port) ?? drainLimits.defaultSyslogPort };
  }
}

function portOf(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw usageError(`--port must be a number from 1 to 65535, not "${raw}".`);
  return n;
}

const where = (d: Drain): string => {
  const x = d.destination;
  switch (d.kind) {
    case "https": return `${x.url} (${x.format})`;
    case "datadog": return `Datadog ${x.site}`;
    case "axiom": return `Axiom ${x.dataset}${x.host ? ` at ${x.host}` : ""}`;
    case "betterstack": return `Better Stack ${x.host}`;
    case "syslog": return `syslog ${x.host}:${x.port}`;
    default: return d.kind;
  }
};
const carries = (d: Drain): string => `${d.projects.length ? d.projects.map((p) => p.slug).join(",") : "all projects"}; ${d.sources.join(",")}; ${d.environments.join(",")}`;
const state = (d: Drain): string => (!d.enabled ? "off" : d.status.lastError ? "failing" : d.status.lastSuccessAt ? "ok" : "no delivery yet");

export default function register(program: Command, ctx: Context): void {
  const drains = program.command("drains").description("Log drains: send the runtime and build logs and the request log to HTTPS, Datadog, Axiom, Better Stack or a syslog server");

  const list = drains.command("list").description("List the drains: where each sends, what it carries and its delivery status")
    .action(async () => {
      const res = await ctx.client().drainsList({ signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No log drains. Add one: \`${nd} drains add logs --type https --url https://logs.example.com/ingest\``);
      ctx.out.result(res, renderTable(["NAME", "GOES TO", "CARRIES", "STATE", "SENT", "DROPPED", "LAST ERROR"], res.items.map((d) => [d.name, where(d), carries(d), state(d), String(d.status.sentLines), String(d.status.droppedLines), d.status.lastError ?? "-"]), ctx.out.style));
    });
  helpAfter(list, [`${nd} drains list`, `${nd} drains list --json`], [exitCodes.forbidden], `Keys and header values are never shown. DROPPED counts lines thrown away, oldest first, because the receiver was down or slow and the buffer was full. ${who}`);

  const add = drains.command("add").description("Add a drain")
    .argument("<name>", "a name for the drain, unique in the account")
    .requiredOption("--type <type>", `${drainKinds.join(", ")} (datadog, axiom and betterstack are not verified against live accounts yet: test the drain)`)
    .option("--url <url>", "https: the address to POST to")
    .option("--format <format>", "https: ndjson (default) or json (one array per delivery)")
    .option("--header <header>", "https: an extra header, \"Name: value\" (repeat for more)", (v: string, all: string[] = []) => [...all, v])
    .option("--site <site>", `datadog: ${datadogSites.join(", ")}`)
    .option("--dataset <name>", "axiom: the dataset")
    .option("--host <host>", "axiom: the API host (default api.axiom.co); betterstack: the source's ingesting host; syslog: the server")
    .option("--port <port>", `syslog: its TLS port (default ${drainLimits.defaultSyslogPort})`)
    .option("--key-stdin", "datadog, axiom, betterstack: read the API key or token from standard input")
    .option("--projects <slugs>", "only these projects, comma separated (default all; only the owner may leave it out)")
    .option("--sources <sources>", `${drainSources.join(", ")} (default all three)`)
    .option("--environments <kinds>", `${environmentKinds.join(", ")} (default both)`)
    .action(async (name: string, opts: Flags) => {
      const body = {
        name, destination: await destinationOf(opts, ctx),
        ...(opts.projects !== undefined && { projects: csv(opts.projects) }),
        ...(opts.sources && { sources: listOf("a source", opts.sources, drainSources) }),
        ...(opts.environments && { environments: listOf("an environment", opts.environments, environmentKinds) }),
      };
      const res = await ctx.client().drainsCreate({ body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [
        `Added ${res.name}: ${where(res)}, carrying ${carries(res)}.`,
        ...(res.signingSecret ? [`Signing secret (shown only now, keep it): ${res.signingSecret}`, `Every delivery has X-Basecamp-Signature: sha256=<HMAC-SHA256 of the body with this secret>.`] : []),
        ...(unverifiedNoteFor(res.kind) ? [unverifiedNoteFor(res.kind)!] : []),
        `Check it arrives: \`${nd} drains test ${res.name}\``,
      ].join("\n"));
    });
  ctx.supportsDryRun(add);
  helpAfter(add, [
    `${nd} drains add logs --type https --url https://logs.example.com/ingest --header "Authorization: Bearer abc"`,
    `printf '%s' "$DD_API_KEY" | ${nd} drains add dd --type datadog --site datadoghq.eu --key-stdin --sources runtime,request`,
    `printf '%s' "$AXIOM_TOKEN" | ${nd} drains add axiom --type axiom --dataset basecamp --key-stdin --environments production`,
    `printf '%s' "$SOURCE_TOKEN" | ${nd} drains add bs --type betterstack --host s1234.eu-nbg-2.betterstackdata.com --key-stdin`,
    `${nd} drains add syslog --type syslog --host logs.example.com --port 6514 --projects shop`,
  ], [exitCodes.usage, exitCodes.forbidden, exitCodes.validation, exitCodes.conflict], [
    `At most ${drainLimits.maxDrains} drains. A private network address is refused unless the owner allowed it (\`${nd} notify settings --allow-private-targets\`).`,
    "An https drain is signed: its secret is printed once. Presets fill in the address, headers and body their service documents. Syslog is RFC 5424 over TLS and needs a certificate the system trusts.",
    who,
  ].join("\n"));

  const update = drains.command("update").description("Change a drain: its name, destination, projects, sources, environments, or switch it off and on")
    .argument("<name>", "the drain's name or id")
    .option("--rename <name>", "a new name")
    .option("--type <type>", "a new destination (replaces the old one, keys included); then give its flags as for `add`")
    .option("--url <url>", "https: the address").option("--format <format>", "https: ndjson or json")
    .option("--header <header>", "https: an extra header, \"Name: value\" (repeat)", (v: string, all: string[] = []) => [...all, v])
    .option("--site <site>", "datadog").option("--dataset <name>", "axiom").option("--host <host>", "axiom, betterstack, syslog").option("--port <port>", "syslog")
    .option("--key-stdin", "read the API key or token from standard input")
    .option("--projects <slugs>", "replace the projects, comma separated").option("--sources <sources>", "replace the sources").option("--environments <kinds>", "replace the environments")
    .option("--enable", "switch it on").option("--disable", "switch it off, keeping its settings")
    .action(async (name: string, opts: Flags) => {
      if (opts.enable && opts.disable) throw usageError("Say --enable or --disable, not both.");
      const anyDestinationFlag = [opts.url, opts.format, opts.header, opts.site, opts.dataset, opts.host, opts.port].some((v) => v !== undefined) || opts.keyStdin;
      if (anyDestinationFlag && !opts.type) throw usageError("A new destination needs --type, and replaces the old one whole.", `For example \`${nd} drains update ${name} --type syslog --host logs.example.com\`.`);
      const body = {
        ...(opts.rename && { name: opts.rename }),
        ...(opts.type && { destination: await destinationOf(opts, ctx) }),
        ...(opts.projects !== undefined && { projects: csv(opts.projects) }),
        ...(opts.sources && { sources: listOf("a source", opts.sources, drainSources) }),
        ...(opts.environments && { environments: listOf("an environment", opts.environments, environmentKinds) }),
        ...((opts.enable || opts.disable) && { enabled: !!opts.enable }),
      };
      if (Object.keys(body).length === 0) throw usageError("Say what to change: --rename, --type with its flags, --projects, --sources, --environments, --enable or --disable.");
      const res = await ctx.client().drainsUpdate({ params: { drain: name }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.name}: ${where(res)}, carrying ${carries(res)}${res.enabled ? "" : " (switched off)"}.`);
    });
  ctx.supportsDryRun(update);
  helpAfter(update, [`${nd} drains update logs --disable`, `${nd} drains update logs --sources runtime,build --environments production`, `${nd} drains update logs --type https --url https://logs.example.com/v2/ingest`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], `A new destination keeps an https drain's signing secret. A drain of another kind cannot become an https one: add a new drain. ${who}`);

  const rm = drains.command("rm").description("Delete a drain (lines still waiting in its buffer are lost)")
    .argument("<name>", "the drain's name or id")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (name: string, opts: Flags) => {
      if (ctx.dryRun) return ctx.out.plan(await ctx.client().drainsDelete({ params: { drain: name }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the drain ${name}`, command: `drains rm ${name}` })) await confirmByName(ctx, { prompt: `Delete the drain ${name}? Type its name to confirm:`, accept: [name] });
      ctx.out.result(await ctx.client().drainsDelete({ params: { drain: name }, signal: ctx.signal }), `Deleted ${name}.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} drains rm logs --yes`, `${nd} drains rm logs --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], who);

  const test = drains.command("test").description("Send one sample line to a drain now and say whether it arrived")
    .argument("<name>", "the drain's name or id")
    .action(async (name: string) => {
      const res = await ctx.client().drainsTest({ params: { drain: name }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      if (!res.ok) throw new CliError({ code: "operation_failed", message: `The sample line to ${name} did not arrive: ${res.error}${res.note ? ` ${res.note}` : ""}`, hint: `Check the drain with \`${nd} drains list\`, fix it with \`${nd} drains update ${name}\` and test again.`, exitCode: exitCodes.operationFailed });
      ctx.out.result(res, `The sample line to ${name} was sent.${res.note ? ` ${res.note}` : ""}`);
    });
  ctx.supportsDryRun(test);
  helpAfter(test, [`${nd} drains test logs`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.operationFailed], who);
}
