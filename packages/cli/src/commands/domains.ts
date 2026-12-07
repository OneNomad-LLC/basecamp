import { defaultRedirectStatus, domainPairs, domainProblem, isWildcard, redirectStatuses, wildcardNote, wwwPair, type Domain, type DomainDnsCheckItem, type DomainDnsOutcome, type DomainDnsRemoval } from "@onenomad/schema/entities/domain";
import type { Command } from "commander";
import { askLine, canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { linkApplies, usableLink } from "../folder-link.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Custom domains of an app. Adding one prints the DNS record to create; verifying checks it from the server.

interface Flags {
  app?: string;
  yes?: boolean;
  redirectTo?: string;
  status?: string;
  www?: string | boolean; // a mode for `add`, a switch for `dns-check`
  replace?: boolean;
  serve?: boolean;
  branch?: string;
  production?: boolean;
  dnsRecord?: boolean;
  replaceDnsRecord?: boolean;
  keepDnsRecords?: boolean;
}

const targetHelp = [
  "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.",
  "Needs a project admin (or the owner) and, for a token, the `domains` scope.",
].join("\n");

/** The name as the API will see it, checked here first so a typo fails before anything is sent. */
function nameArg(raw: string): string {
  const name = raw.trim().toLowerCase().replace(/\.$/, "");
  const problem = domainProblem(name);
  if (problem) throw usageError(`"${raw}" cannot be a custom domain, so nothing was sent. ${problem}`, `Give the name only, for example \`${nd} domains add shop.example.com\`.`);
  return name;
}

/** The record to create, laid out so it can be copied: type, name, value; and the alternative when there is one. */
function recordText(d: Domain, ctx: Context): string {
  const rows = [[d.record.type, d.record.name, d.record.value]];
  const lines = ["Create this DNS record at your DNS provider:", indent(renderTable(["TYPE", "NAME", "VALUE"], rows, ctx.out.style))];
  if (d.alternative) {
    lines.push(`Or, instead of the A record (it follows the app if the server's address changes):`, indent(renderTable(["TYPE", "NAME", "VALUE"], [[d.alternative.type, d.alternative.name, d.alternative.value]], ctx.out.style)));
  }
  return lines.join("\n");
}

/** `--status` as a number the API accepts, checked here so a typo fails before anything is sent. */
function statusFlag(raw: string | undefined): (typeof redirectStatuses)[number] | undefined {
  if (raw === undefined) return undefined;
  const status = redirectStatuses.find((s) => String(s) === raw.trim());
  if (!status) throw usageError(`"${raw}" is not a redirect status, so nothing was sent.`, `Use ${redirectStatuses.join(", ")} (${defaultRedirectStatus}, a permanent redirect that keeps the method, is the default).`);
  return status;
}

/** The environment a domain serves, for a table cell. */
const envCell = (branch: string | null): string => (branch === null ? "production" : `preview:${branch}`);

/** `--branch`, checked here so an empty name fails before anything is sent. */
function branchFlag(raw: string): string {
  if (!raw.trim()) throw usageError("--branch needs a branch name, so nothing was sent.", `Give the branch as git shows it, for example \`${nd} domains add beta.example.com --branch develop\`.`);
  return raw;
}

/** The DNS state of a domain, for a table cell: a verified domain whose DNS has moved is `invalid configuration` (it keeps serving). */
const statusCell = (d: { status: string; misconfiguredSince: string | null }): string => (d.misconfiguredSince ? "invalid configuration" : d.status);

/** When the server last checked a domain's DNS, for a table cell. */
const checkedCell = (c: Domain["check"]): string => (c ? `${c.at.slice(0, 16).replace("T", " ")} ${c.passed ? "ok" : "not pointing here"}` : "-");

/** What to fix, for each domain whose DNS has moved. */
const invalidLines = (items: readonly { hostname: string; misconfiguredSince: string | null; check: Domain["check"] }[]): string[] =>
  items.filter((d) => d.misconfiguredSince).map((d) => `Invalid configuration: ${d.hostname} keeps serving, but ${d.check?.message ?? "its DNS no longer points at this server."}`);

/** A redirect, for a table cell. */
const redirectCell = (r: Domain["redirect"]): string => (r ? `${r.status} -> ${r.to}` : "-");

const redirectSentence = (d: Domain): string => (d.branch ? `, for the ${d.branch} preview` : "") + (d.redirect ? `, redirecting to ${d.redirect.to} with ${d.redirect.status}` : "");

/** Which half redirects, asked at a terminal when an apex or a www is added alone. Enter (or anything else) adds the name alone. */
async function askPair(ctx: Context, hostname: string): Promise<(typeof domainPairs)[number] | undefined> {
  const pair = wwwPair(hostname)!;
  const answer = await askLine(ctx, [
    `Also add ${pair.added === "apex" ? pair.www : pair.apex}? Type `,
    `apex-to-www (${pair.apex} redirects to ${pair.www}, the usual choice), www-to-apex (the other way round), both (the app on both) or press Enter for ${hostname} alone:`,
  ].join(""));
  return domainPairs.find((p) => p === answer);
}

const recordLine = (r: { name: string; type: string; value: string }) => `${r.type} ${r.name} -> ${r.value}`;

/** One name's place at the connected DNS providers, in a line. */
function checkLine(i: DomainDnsCheckItem): string {
  const at = i.zone ? ` (zone ${i.zone}${i.connection ? `, connection ${i.connection}` : ""})` : "";
  const want = recordLine(i.record);
  switch (i.state) {
    case "missing": return `${i.hostname}: managed here${at}. Basecamp can create ${want}.${i.note ? ` ${i.note}` : ""}`;
    case "right": return `${i.hostname}: managed here${at}, and ${want} is already there.`;
    case "conflict": return `${i.hostname}: managed here${at}, but it has ${i.found.join(", ")}. Replacing makes ${want} and deletes those.`;
    case "unreadable": return `${i.hostname}: the provider could not be asked${at}. ${i.note ?? ""}`.trim();
    default: return `${i.hostname}: not managed here${at}. ${i.note ?? ""} Create ${want} where its DNS is served.`.replace(/ {2,}/g, " ");
  }
}

/** At a terminal, before adding: when the name's zone is managed here and the name has other records, ask whether to replace them. Anyone but the owner, or any failure, asks nothing. */
async function askReplace(ctx: Context, project: string, app: string, hostname: string, pair: boolean): Promise<boolean> {
  let items: DomainDnsCheckItem[];
  try { items = (await ctx.client().domainsDnsCheck({ params: { project, app }, query: { hostname, ...(pair && { pair: true }) }, signal: ctx.signal })).items; }
  catch { return false; }
  const clashing = items.filter((i) => i.state === "conflict");
  if (!clashing.length) return false;
  const answer = await askLine(ctx, `${clashing.map(checkLine).join("\n")}\nReplace ${clashing.length === 1 ? "it" : "them"}? Type yes to replace, or press Enter to add the domain and leave DNS as it is:`);
  return answer.trim().toLowerCase() === "yes" || answer.trim().toLowerCase() === "y";
}

/** What adding the domain did at the DNS provider, one line a record (nothing when the zone is not managed here). */
function dnsOutcomeLines(o: DomainDnsOutcome | null): string[] {
  if (!o) return [];
  return [
    ...o.created.map((r) => `Created ${recordLine(r)} at your DNS provider (zone ${o.zone}).${o.replaced.some((x) => x.name === r.name) ? ` It replaced ${o.replaced.find((x) => x.name === r.name)!.was.join(", ")}.` : ""}`),
    ...o.kept.map((r) => `Kept ${recordLine(r)}: the zone already has it. Removing the domain will not remove it.`),
    ...o.conflicts.map((r) => `Did not create ${recordLine(r)}: ${r.name} already has ${r.found.join(", ")}. To replace that with this record: \`${nd} domains dns-record ${r.name} --replace\`.`),
    ...(o.warning ? [`Warning: ${o.warning}`] : []),
  ];
}

/** What removing the domain did to the records Basecamp made for it. */
function dnsRemovalLines(o: DomainDnsRemoval | null): string[] {
  if (!o) return [];
  return [...o.removed.map((r) => `Deleted ${recordLine(r)} at your DNS provider.`), ...o.left.map((r) => `Left ${recordLine(r)} at your DNS provider: ${r.why}`)];
}

const indent = (s: string) => s.split("\n").map((l) => `  ${l}`).join("\n");

export default function register(program: Command, ctx: Context): void {
  const domains = program.command("domains").description("Custom domains of an app: add one and see the DNS record to create, verify it, list, remove");
  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)");

  const add = target(domains.command("add").description("Add a custom domain to the app: shows the DNS record to create"))
    .argument("<name>", "the domain, for example shop.example.com, or a wildcard such as *.example.com")
    .option("--redirect-to <name>", "redirect this name to another domain of the app instead of serving the app")
    .option("--status <code>", `the redirect's status: ${redirectStatuses.join(", ")} (default ${defaultRedirectStatus})`)
    .option("--branch <name>", "serve this git branch's preview instead of production")
    .option("--www <mode>", `for an apex or its www, add the other half too: ${domainPairs.join(", ")}`)
    .option("--dns-record", "create the DNS record at the provider (the default when the name's zone is managed in Basecamp)")
    .option("--no-dns-record", "do not create the DNS record")
    .option("--replace-dns-record", "replace what the name already has at the provider (another A or AAAA, a CNAME) instead of leaving it")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const redirectStatus = statusFlag(opts.status);
      const redirectTo = opts.redirectTo === undefined ? undefined : nameArg(opts.redirectTo);
      let pair = domainPairs.find((p) => p === opts.www);
      if (opts.www !== undefined && !pair) throw usageError(`"${opts.www}" is not a www mode, so nothing was sent.`, `Use ${domainPairs.join(", ")}.`);
      if (pair && redirectTo) throw usageError("--www and --redirect-to cannot be used together, so nothing was sent.", "--www decides which half redirects; use --redirect-to for any other name.");
      if (pair && !wwwPair(hostname)) throw usageError(`${hostname} has no www pair, so nothing was sent.`, "--www is for an apex (example.com) or its www (www.example.com).");
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      if (!pair && !redirectTo && !ctx.dryRun && wwwPair(hostname) && canPrompt(ctx)) pair = await askPair(ctx, hostname);
      const replace = !!opts.replaceDnsRecord || (!ctx.dryRun && opts.dnsRecord !== false && canPrompt(ctx) && await askReplace(ctx, project, app, hostname, !!pair));
      const body = { hostname, ...(redirectTo && { redirectTo }), ...(redirectStatus && { redirectStatus }), ...(opts.branch !== undefined && { branch: branchFlag(opts.branch) }), ...(pair && { pair }),
        ...(opts.dnsRecord !== undefined && { dnsRecord: opts.dnsRecord }), ...(replace && { replaceDnsRecord: true }) };
      const res = await ctx.client().domainsAdd({ params: { project, app }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const { companion } = res;
      // The instructions are for a record nobody made: one Basecamp created, or found right, needs none.
      const done = (d: Domain) => !!res.dnsRecords && [...res.dnsRecords.created, ...res.dnsRecords.kept].some((r) => r.name === d.hostname);
      const lines = [`Added ${res.hostname} (${res.status})${redirectSentence(res)}.`, ...(done(res) ? [] : [recordText(res, ctx)])];
      if (companion) lines.push(`Added ${companion.hostname} (${companion.status})${redirectSentence(companion)}.`, ...(done(companion) ? [] : [recordText(companion, ctx)]));
      lines.push(...dnsOutcomeLines(res.dnsRecords));
      if (isWildcard(hostname)) lines.push(wildcardNote(hostname));
      if (res.warning) lines.push(`Warning: ${res.warning}`);
      lines.push(`Then run: \`${nd} domains verify ${res.hostname}\`${companion ? ` and \`${nd} domains verify ${companion.hostname}\`` : ""}`);
      const other = wwwPair(hostname);
      if (other && !companion && !res.redirect) lines.push(`Its ${other.added === "apex" ? "www" : "apex"} is not added: \`${nd} domains add ${hostname} --www apex-to-www\` adds both, one redirecting to the other.`);
      ctx.out.result(res, lines.join("\n"));
    });
  ctx.supportsDryRun(add);
  helpAfter(
    add,
    [`${nd} domains add shop.example.com`, `${nd} domains add shop.example.com --app web --dry-run`, `${nd} domains add example.com --www apex-to-www`, `${nd} domains add beta.example.com --branch develop`, `${nd} domains add old.example.com --redirect-to example.com --status 301`, `${nd} domains add "*.example.com"`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [
      "Adds the name to the app's production environment (or, with --branch, to the preview of that git branch: it shows the branch's live version, follows each deploy of it and has no route while the branch has nothing live), as `pending`, and prints the DNS record to create at your DNS provider (an A record to the server's IPv4 address; for a subdomain on a server with a domain, a CNAME to the app's automatic address also works). Nothing is routed until `domains verify` finds the record.",
      "For an app imported from GitHub, a --branch the repository does not have (and with no preview yet) is added all the same, with a warning: the branch may be created later.",
      "A name serves one app on this server: adding one that another app has is refused (exit 11). An IP address and the server's own names (and a wildcard that would cover them) are refused (exit 6).",
      "A wildcard such as \"*.example.com\" (quote it, so the shell leaves the star alone) serves the app on every name one label below example.com. It needs a wildcard DNS record (`*` at the DNS provider), each name gets a certificate on its first visit, and a domain added on its own wins over it. A wildcard can redirect (--redirect-to) but cannot be a redirect target, and has no www pair.",
      `--redirect-to makes the name redirect (${defaultRedirectStatus} unless --status says otherwise, keeping the path and query) to another domain of the same app that serves it. The proxy answers it, the app is never reached. A domain of another app, the name itself, a redirecting domain and an unknown name are refused (exit 6).`,
      "When the name's zone is managed in Basecamp (a DNS connection holds it, `dns connect`), the DNS record is created at the provider as well: A to this server's IPv4 address, `*` for a wildcard, both names for --www. A record the zone already has with the right value is kept and left out when the domain is removed; one with another value, or a CNAME at the name, is reported and left unless --replace-dns-record (at a terminal it asks first, showing what is there). --no-dns-record skips it. A zone added at the provider since it was connected is found: the providers are asked again when the name is in none of the zones Basecamp knows. If the provider refuses, the domain is still added and the answer says so. Only the account owner changes DNS records.",
      "--www adds an apex and its www together: apex-to-www makes the apex redirect to www (Vercel's default), www-to-apex the reverse, both serves the app on both. At a terminal, adding an apex or a www alone asks which; with no terminal it adds just the name.",
      targetHelp,
    ].join("\n"),
  );

  const update = target(domains.command("update").description("Change what a domain does: redirect to another domain of the app, or serve the app again"))
    .argument("<name>", "the domain")
    .option("--redirect-to <name>", "redirect to this other domain of the app")
    .option("--serve", "stop redirecting: serve the app again")
    .option("--branch <name>", "serve this git branch's preview")
    .option("--production", "serve production again")
    .option("--status <code>", `the redirect's status: ${redirectStatuses.join(", ")} (a new redirect gets ${defaultRedirectStatus})`)
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const redirectStatus = statusFlag(opts.status);
      if (opts.branch !== undefined && opts.production) throw usageError("--branch and --production cannot be used together, so nothing was sent.", "--branch picks a git branch's preview; --production goes back to production.");
      if (opts.serve && (opts.redirectTo !== undefined || redirectStatus)) throw usageError("--serve cannot be used with --redirect-to or --status, so nothing was sent.", "--serve stops the redirect; --redirect-to and --status change it.");
      if (!opts.serve && opts.redirectTo === undefined && !redirectStatus && opts.branch === undefined && !opts.production) throw usageError("Nothing to change, so nothing was sent.", `Give --redirect-to <name>, --status <code>, --serve, --branch <name> or --production, for example \`${nd} domains update www.example.com --redirect-to example.com\`.`);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const body = { ...(opts.serve && { redirectTo: null }), ...(opts.redirectTo !== undefined && { redirectTo: nameArg(opts.redirectTo) }), ...(redirectStatus && { redirectStatus }), ...(opts.production && { branch: null }), ...(opts.branch !== undefined && { branch: branchFlag(opts.branch) }) };
      const res = await ctx.client().domainsUpdate({ params: { project, app, domain: hostname }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const what = res.redirect ? `${res.hostname} now redirects to ${res.redirect.to} with ${res.redirect.status}.` : res.branch ? `${res.hostname} serves the ${res.branch} preview.` : `${res.hostname} serves the app.`;
      ctx.out.result(res, res.warning ? `${what}\nWarning: ${res.warning}` : what);
    });
  ctx.supportsDryRun(update);
  helpAfter(
    update,
    [`${nd} domains update www.example.com --redirect-to example.com`, `${nd} domains update www.example.com --status 301`, `${nd} domains update www.example.com --serve`, `${nd} domains update beta.example.com --branch develop`, `${nd} domains update beta.example.com --production`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    [
      "--branch serves a git branch's preview (its live version, followed on every deploy of the branch; protected as a preview address) and --production goes back to production. A redirect stays in the environment of its target, so a domain others redirect to cannot move without them (exit 6).",
      `Makes the domain redirect to another domain of the same app (${defaultRedirectStatus} by default, keeping the path and query), or serve the app again with --serve. The target must serve the app: not the domain itself, not a redirecting domain, not another app's (exit 6). A domain that other domains redirect to cannot become a redirect: point them elsewhere first (exit 6). A verified domain changes at once.`,
      targetHelp,
    ].join("\n"),
  );

  const dnsCheck = target(domains.command("dns-check").description("Show whether a connected DNS provider holds the name's zone and what is at the name now"))
    .argument("<name>", "the domain, added or not yet")
    .option("--www", "also check its apex or www half")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().domainsDnsCheck({ params: { project, app }, query: { hostname, ...(opts.www && { pair: true }) }, signal: ctx.signal });
      const next = res.items.some((i) => i.state === "conflict") ? [`To replace what is there once the domain is added: \`${nd} domains dns-record <name> --replace\`.`] : [];
      ctx.out.result(res, [...res.items.map(checkLine), ...next].join("\n"));
    });
  helpAfter(
    dnsCheck,
    [`${nd} domains dns-check shop.example.com`, `${nd} domains dns-check example.com --www`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    [
      "Reads the connected DNS providers (`dns connect`) and changes nothing. Each name is: managed here with no record (Basecamp can create it), managed with the record already right, managed with other records at the name (they are only replaced when asked), not managed (and why, for example a zone whose nameservers are elsewhere), or a provider that could not be asked.",
      "When the name is in none of the zones Basecamp knows, the providers are asked again, so a zone added there since it was connected is found. Only the account owner reads DNS connections (exit 3 for anyone else).",
      targetHelp,
    ].join("\n"),
  );

  const dnsRecord = target(domains.command("dns-record").description("Create an added domain's DNS record at the connected provider that holds its zone"))
    .argument("<name>", "the domain")
    .option("--replace", "delete the other A, AAAA, CNAME or ALIAS records at the name first")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().domainsDnsRecord({ params: { project, app, domain: hostname }, body: { ...(opts.replace && { replace: true }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [...dnsOutcomeLines(res.dnsRecords), `${res.domain.hostname} is ${res.domain.status}.${res.domain.status === "pending" ? ` The server checks again on its own; \`${nd} domains verify ${res.domain.hostname}\` checks now.` : ""}`].join("\n"));
    });
  ctx.supportsDryRun(dnsRecord);
  helpAfter(
    dnsRecord,
    [`${nd} domains dns-record shop.example.com`, `${nd} domains dns-record shop.example.com --replace --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    [
      "For a domain added before its zone was connected, or one whose name had other records: creates its A record to this server at the provider and checks the domain right after. Other records at the name are reported and left unless --replace, which deletes them after the new record is made. A name no connected zone can change is refused (exit 11), with the record to create by hand. Only the account owner changes DNS.",
      targetHelp,
    ].join("\n"),
  );

  const verify = target(domains.command("verify").description("Check from the server that the name points at it, and start serving it"))
    .argument("<name>", "the domain")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().domainsVerify({ params: { project, app, domain: hostname }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const { domain, check } = res;
      if (check.passed) {
        ctx.out.result(res, [`Verified ${domain.hostname}. ${check.message}`, `It answers at ${domain.url}`].join("\n"));
        return;
      }
      // Not yet is the normal state while DNS spreads, so it is an answer, not an error: --json carries check.passed.
      ctx.out.result(res, [
        domain.status === "verified" ? `Invalid configuration: ${domain.hostname} is verified and keeps serving, but its DNS does not point at this server now.` : `Not verified yet: ${domain.hostname} stays pending.`,
        `Expected: ${check.expected}`,
        `Found:    ${check.found.length ? check.found.join(", ") : "nothing"}`,
        check.message,
        recordText(domain, ctx),
        `Run \`${nd} domains verify ${domain.hostname}\` again once it is in place.`,
      ].join("\n"));
    });
  ctx.supportsDryRun(verify);
  helpAfter(
    verify,
    [`${nd} domains verify shop.example.com`, `${nd} domains verify shop.example.com --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    [
      "Looks the name up from the server. If it points at the server, the domain becomes `verified`, serves the app's live version (and follows each deploy and rollback), and, on a server with a domain, gets its own certificate. The server also checks on its own (every minute for the first hour after a domain is added, then every 15 minutes for 14 days, then hourly; a verified domain hourly), so a pending domain verifies itself once its record is in place, and a verified one whose DNS moves shows as invalid configuration (it keeps serving) and is notified once (`domain.misconfigured`). If not, it stays pending and the answer says what DNS returned and what was expected: exit 0 either way, so look at `check.passed` in --json. Safe to repeat.",
      targetHelp,
    ].join("\n"),
  );

  const list = target(domains.command("list").alias("ls").description("List custom domains: the app's, or every project's when no app is chosen"))
    .action(async (opts: Flags) => {
      const link = opts.app === undefined ? usableLink(ctx, ctx.cwd) : null;
      if (opts.app === undefined && !(link && linkApplies(ctx, link))) {
        // No app named and none linked to this folder: every domain the caller can see (one project's with --project).
        const res = await ctx.client().domainsListAll({ ...(ctx.config.project && { query: { project: ctx.config.project } }), signal: ctx.signal });
        if (res.items.length === 0) return ctx.out.result(res, `No custom domains. Add one: \`${nd} domains add shop.example.com --app <app>\``);
        const table = renderTable(["NAME", "PROJECT", "APP", "ENV", "DNS", "LAST CHECK", "CERTIFICATE", "REDIRECT", "ADDED"], res.items.map((d) => [d.hostname, d.project.slug, d.app.slug, envCell(d.branch), statusCell(d), checkedCell(d.check), d.certificate, redirectCell(d.redirect), d.createdAt.slice(0, 10)]), ctx.out.style);
        const pending = res.items.filter((d) => d.status !== "verified").length;
        return ctx.out.result(res, [table, ...(pending ? [`${pending} not verified yet: the server checks on its own, or run \`${nd} domains verify <name> --project <project> --app <app>\`.`] : []), ...invalidLines(res.items)].join("\n"));
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const res = await ctx.client().domainsList({ params: { project, app }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No custom domains. Add one: \`${nd} domains add shop.example.com\``);
      const pending = res.items.filter((d) => d.status !== "verified");
      const table = renderTable(["NAME", "ENV", "STATUS", "LAST CHECK", "RECORD", "REDIRECT", "URL"], res.items.map((d) => [d.hostname, envCell(d.branch), statusCell(d), checkedCell(d.check), `${d.record.type} ${d.record.value}`, redirectCell(d.redirect), d.url]), ctx.out.style);
      ctx.out.result(res, [table, ...(pending.length ? [`${pending.length} not verified yet: create the record shown; the server checks on its own, or run \`${nd} domains verify <name>\`.`] : []), ...invalidLines(res.items)].join("\n"));
    });
  helpAfter(list, [`${nd} domains list`, `${nd} domains ls --project shop`, `${nd} domains list --app web --json`], [exitCodes.forbidden, exitCodes.notFound],
    ["With --app, or in a folder linked to an app, it lists that app's domains with the DNS record each needs. With neither it lists every domain on the projects you can see (--project narrows it to one): project, app, environment, DNS status, certificate state, where it redirects and the day it was added.", targetHelp].join("\n"));

  const rm = target(domains.command("rm").description("Remove a custom domain: it stops answering at once"))
    .argument("<name>", "the domain")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .option("--keep-dns-records", "leave the DNS records Basecamp made for the domain at the provider")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const params = { project, app, domain: hostname };
      const query = opts.keepDnsRecords ? { dnsRecords: false } : {};
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.domainsRemove({ params, query, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the domain ${hostname}`, command: `domains rm ${hostname}` })) {
        await confirmByName(ctx, { prompt: `Remove the domain ${hostname}? It stops answering at once. Type its name to confirm:`, accept: [hostname] });
      }
      const res = await client.domainsRemove({ params, query, signal: ctx.signal });
      ctx.out.result({ ...res, hostname }, [`Removed ${hostname}. The app's automatic address is not affected.`, ...dnsRemovalLines(res.dns)].join("\n"));
    });
  ctx.supportsDryRun(rm);
  helpAfter(
    rm,
    [`${nd} domains rm shop.example.com`, `${nd} domains rm shop.example.com --yes`, `${nd} domains rm shop.example.com --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict],
    [
      "Drops the route and the record of the domain. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The DNS records Basecamp made for it at the provider (when its zone is managed here) are deleted too, and no others; one changed at the provider since is left, with a note. --keep-dns-records leaves them all. The certificate stays in the proxy's storage; that is harmless. A domain that other domains redirect to is refused with their names (exit 11): remove them, or change their redirect with `domains update`, first.",
      targetHelp,
    ].join("\n"),
  );
}
