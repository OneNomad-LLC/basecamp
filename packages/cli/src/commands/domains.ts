import { domainProblem, type Domain } from "@onenomad/schema/entities/domain";
import type { Command } from "commander";
import { canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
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

const indent = (s: string) => s.split("\n").map((l) => `  ${l}`).join("\n");

export default function register(program: Command, ctx: Context): void {
  const domains = program.command("domains").description("Custom domains of an app: add one and see the DNS record to create, verify it, list, remove");
  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)");

  const add = target(domains.command("add").description("Add a custom domain to the app: shows the DNS record to create"))
    .argument("<name>", "the domain, for example shop.example.com")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().domainsAdd({ params: { project, app }, body: { hostname }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [
        `Added ${res.hostname} (${res.status}).`,
        recordText(res, ctx),
        `Then run: \`${nd} domains verify ${res.hostname}\``,
      ].join("\n"));
    });
  ctx.supportsDryRun(add);
  helpAfter(
    add,
    [`${nd} domains add shop.example.com`, `${nd} domains add shop.example.com --app web --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [
      "Adds the name to the app's production environment, as `pending`, and prints the DNS record to create at your DNS provider (an A record to the server's IPv4 address; for a subdomain on a server with a domain, a CNAME to the app's automatic address also works). Nothing is routed until `domains verify` finds the record.",
      "A name serves one app on this server: adding one that another app has is refused (exit 11). A wildcard, an IP address and the server's own names are refused (exit 6).",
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
        `Not verified yet: ${domain.hostname} stays pending.`,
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
      "Looks the name up from the server. If it points at the server, the domain becomes `verified`, serves the app's live version (and follows each deploy and rollback), and, on a server with a domain, gets its own certificate. If not, it stays pending and the answer says what DNS returned and what was expected: exit 0 either way, so look at `check.passed` in --json. Safe to repeat.",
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
        const table = renderTable(["NAME", "PROJECT", "APP", "ENV", "DNS", "CERTIFICATE", "ADDED"], res.items.map((d) => [d.hostname, d.project.slug, d.app.slug, d.environment, d.status, d.certificate, d.createdAt.slice(0, 10)]), ctx.out.style);
        const pending = res.items.filter((d) => d.status !== "verified").length;
        return ctx.out.result(res, pending ? `${table}\n${pending} not verified yet: run \`${nd} domains verify <name> --project <project> --app <app>\`.` : table);
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const res = await ctx.client().domainsList({ params: { project, app }, signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No custom domains. Add one: \`${nd} domains add shop.example.com\``);
      const pending = res.items.filter((d) => d.status !== "verified");
      const table = renderTable(["NAME", "STATUS", "RECORD", "URL"], res.items.map((d) => [d.hostname, d.status, `${d.record.type} ${d.record.value}`, d.url]), ctx.out.style);
      ctx.out.result(res, pending.length ? `${table}\n${pending.length} not verified yet: create the record shown, then run \`${nd} domains verify <name>\`.` : table);
    });
  helpAfter(list, [`${nd} domains list`, `${nd} domains ls --project shop`, `${nd} domains list --app web --json`], [exitCodes.forbidden, exitCodes.notFound],
    ["With --app, or in a folder linked to an app, it lists that app's domains with the DNS record each needs. With neither it lists every domain on the projects you can see (--project narrows it to one): project, app, environment, DNS status, certificate state and the day it was added.", targetHelp].join("\n"));

  const rm = target(domains.command("rm").description("Remove a custom domain: it stops answering at once"))
    .argument("<name>", "the domain")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .action(async (raw: string, opts: Flags) => {
      const hostname = nameArg(raw);
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const params = { project, app, domain: hostname };
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.domainsRemove({ params, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the domain ${hostname}`, command: `domains rm ${hostname}` })) {
        await confirmByName(ctx, { prompt: `Remove the domain ${hostname}? It stops answering at once. Type its name to confirm:`, accept: [hostname] });
      }
      const res = await client.domainsRemove({ params, signal: ctx.signal });
      ctx.out.result({ ...res, hostname }, `Removed ${hostname}. The app's automatic address is not affected.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(
    rm,
    [`${nd} domains rm shop.example.com`, `${nd} domains rm shop.example.com --yes`, `${nd} domains rm shop.example.com --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    [
      "Drops the route and the record of the domain. A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). The certificate stays in the proxy's storage; that is harmless.",
      targetHelp,
    ].join("\n"),
  );
}
