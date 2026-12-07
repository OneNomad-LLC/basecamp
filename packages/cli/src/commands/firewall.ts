import { firewallActions, firewallFields, firewallLimits, firewallOps, firewallOpsByField, firewallRanges, type Firewall, type FirewallCondition, type FirewallRule } from "@onenomad/schema/entities/firewall";
import type { Command } from "commander";
import { confirmByName, needsPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// A project's firewall (task 10.3, Q-27): ordered rules (IP or range, country, path, method, host, user agent; deny, allow, challenge, rate limit), an IP block list and attack
// challenge mode. A project's admins change it; any member may read it.

interface Flags {
  action?: string; when?: string[]; requests?: string; window?: string; position?: string; to?: string; rename?: string; off?: boolean; enable?: boolean; disable?: boolean;
  note?: string; range?: string; yes?: boolean;
}

const who = "The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `deploy` scope; changing needs the project admin role. A server installed before the edge gate cannot switch anything on until it is upgraded (exit 11).";
const collect = (value: string, previous: string[] = []) => [...previous, value];

/** `country is NL,DE` or `path starts_with /admin,/wp-` as a condition: field, operator (`is not` for is_not), then the values, comma separated. */
export function conditionOf(raw: string): FirewallCondition {
  const m = /^\s*(\S+)\s+(is not|is_not|\S+)\s+(.+?)\s*$/.exec(raw);
  const field = m?.[1]?.replace("-", "_");
  const op = m?.[2]?.replace(" ", "_");
  if (!m || !field || !op) throw usageError(`"${raw}" is not a condition. Write: <field> <operator> <values>, for example "country is NL,DE".`, `Fields: ${firewallFields.join(", ")}. Operators: ${firewallOps.join(", ")}.`);
  if (!(firewallFields as readonly string[]).includes(field)) throw usageError(`"${field}" is not a field to match on.`, `Use ${firewallFields.join(", ")}.`);
  const allowed = firewallOpsByField[field as FirewallCondition["field"]];
  if (!(allowed as readonly string[]).includes(op)) throw usageError(`A ${field} condition takes ${allowed.join(", ")}, not "${op}".`);
  const values = m[3]!.split(",").map((v) => v.trim()).filter((v) => v !== "");
  if (values.length === 0) throw usageError(`"${raw}" has no values.`);
  return { field: field as FirewallCondition["field"], op: op as FirewallCondition["op"], values };
}

const say = (c: FirewallCondition): string => `${c.field} ${c.op.replace("_", " ")} ${c.values.join(", ")}`;
const when = (r: Pick<FirewallRule, "conditions">): string => (r.conditions.length ? r.conditions.map(say).join(" and ") : "every request");
const doing = (r: FirewallRule): string => (r.action === "rate_limit" && r.rateLimit ? `rate limit ${r.rateLimit.requests} per ${r.rateLimit.windowSeconds}s` : r.action);

function whole(what: string, raw: string | undefined, min = 1): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) throw usageError(`${what} must be a whole number from ${min}, not "${raw}".`);
  return n;
}

function describe(f: Firewall, style: Parameters<typeof renderTable>[2]): string {
  return [
    `Attack challenge mode: ${f.attackChallenge ? "ON" : "off"}${f.active ? "" : "   (this server has no edge gate: nothing is enforced until it is upgraded)"}`,
    "",
    f.rules.length ? renderTable(["#", "ID", "NAME", "WHEN", "DOES", "ON"], f.rules.map((r) => [String(r.position), r.id, r.name, when(r), doing(r), r.enabled ? "yes" : "no"]), style) : `No rules. Add one: \`${nd} firewall rules add "block Germany" --action deny --when "country is DE"\``,
    "",
    f.blocked.length ? `Blocked:\n${f.blocked.map((b) => `  ${b.value}${b.note ? `  (${b.note})` : ""}`).join("\n")}` : "Nothing on the IP block list.",
  ].join("\n");
}

export default function register(program: Command, ctx: Context): void {
  const fw = program.command("firewall").description("A project's firewall: ordered rules, an IP block list and attack challenge mode, in front of every address of its apps");

  const show = fw.command("show").description("Show the rules in the order they run, the block list and whether attack challenge mode is on")
    .action(async () => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallGet({ params: { project }, signal: ctx.signal });
      ctx.out.result(res, describe(res, ctx.out.style));
    });
  helpAfter(show, [`${nd} firewall show`, `${nd} firewall show --json`], [exitCodes.forbidden, exitCodes.notFound], who);

  const rules = fw.command("rules").description("The rules: the first whose conditions all hold decides");

  /** A rule named by id, by name or by its position; resolved with one read. */
  async function ruleId(project: string, ref: string): Promise<string> {
    if (/^fwr_/.test(ref)) return ref;
    const f = await ctx.client().firewallGet({ params: { project }, signal: ctx.signal });
    const hit = f.rules.find((r) => r.name === ref) ?? f.rules.find((r) => String(r.position) === ref);
    if (!hit) throw usageError(`There is no rule "${ref}" in this project.`, `\`${nd} firewall show\` lists them with their ids, names and positions.`);
    return hit.id;
  }

  const limitFlags = (c: Command): Command => c
    .option("--requests <n>", "rate limit: requests one address may make in a window")
    .option("--window <seconds>", "rate limit: the window, in seconds");

  const add = limitFlags(rules.command("add").description("Add a rule").argument("<name>", "what the rule is for")
    .requiredOption("--action <action>", `${firewallActions.join(", ")}`)
    .option("--when <condition>", "a condition, repeatable (all must hold): \"<field> <operator> <values>\" such as \"country is NL,DE\"; none: every request", collect)
    .option("--position <n>", "where in the order, 1 is first (default: last)")
    .option("--off", "add it switched off"))
    .action(async (name: string, opts: Flags) => {
      const action = opts.action!;
      if (!(firewallActions as readonly string[]).includes(action)) throw usageError(`--action must be one of ${firewallActions.join(", ")}, not "${action}".`);
      const requests = whole("--requests", opts.requests), windowSeconds = whole("--window", opts.window);
      if (action === "rate_limit" && (requests === undefined || windowSeconds === undefined)) throw usageError("A rate limit rule needs --requests and --window, so nothing was sent.", "For example --requests 100 --window 60.");
      if (action !== "rate_limit" && (requests !== undefined || windowSeconds !== undefined)) throw usageError("--requests and --window go with --action rate_limit only.");
      const position = whole("--position", opts.position);
      const project = await resolveProject(ctx);
      const body = {
        name, action: action as FirewallRule["action"] & (typeof firewallActions)[number], conditions: (opts.when ?? []).map(conditionOf),
        ...(action === "rate_limit" && { rateLimit: { requests: requests!, windowSeconds: windowSeconds! } }), ...(position !== undefined && { position }), ...(opts.off && { enabled: false }),
      };
      const res = await ctx.client().firewallRulesCreate({ params: { project }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Added rule ${res.position}: ${res.name} (${doing(res)} when ${when(res)})${res.enabled ? "" : ", switched off"}.`);
    });
  ctx.supportsDryRun(add);
  helpAfter(add, [
    `${nd} firewall rules add "block Germany" --action deny --when "country is DE"`,
    `${nd} firewall rules add "slow the API" --action rate_limit --when "path starts_with /api" --requests 100 --window 60`,
    `${nd} firewall rules add "office" --action allow --when "ip is 203.0.113.0/24" --position 1`,
    `${nd} firewall rules add "check logins" --action challenge --when "path is /login" --when "method is POST"`,
  ], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], [
    `Fields: ${firewallFields.join(", ")}. Operators: is, is not (none of the values), starts_with, ends_with, contains (not every field takes every one; the error says). Several values after the operator are any-of, comma separated. An ip value is an address or a range such as 203.0.113.0/24; a country is a two-letter code.`,
    `Actions: deny (403), allow (let through and skip the rest, attack challenge mode included), challenge (a proof-of-work page; a pass lasts an hour), rate_limit (past --requests per --window seconds from one address: 429 with Retry-After). At most ${firewallLimits.rules} rules.`,
    who,
  ].join("\n"));

  const set = limitFlags(rules.command("set").description("Change a rule: its name, action, conditions or limit, or switch it off or on")
    .argument("<rule>", "the rule's id, name or position")
    .option("--rename <name>", "a new name")
    .option("--action <action>", firewallActions.join(", "))
    .option("--when <condition>", "replace the conditions with these (repeatable)", collect)
    .option("--enable", "switch it on").option("--disable", "switch it off"))
    .action(async (ref: string, opts: Flags) => {
      if (opts.enable && opts.disable) throw usageError("Say --enable or --disable, not both.");
      if (opts.action && !(firewallActions as readonly string[]).includes(opts.action)) throw usageError(`--action must be one of ${firewallActions.join(", ")}, not "${opts.action}".`);
      const requests = whole("--requests", opts.requests), windowSeconds = whole("--window", opts.window);
      const body = {
        ...(opts.rename && { name: opts.rename }), ...(opts.action && { action: opts.action as (typeof firewallActions)[number] }), ...(opts.when && { conditions: opts.when.map(conditionOf) }),
        ...(requests !== undefined && windowSeconds !== undefined && { rateLimit: { requests, windowSeconds } }), ...((opts.enable || opts.disable) && { enabled: !!opts.enable }),
      };
      if ((requests === undefined) !== (windowSeconds === undefined)) throw usageError("--requests and --window go together.");
      if (Object.keys(body).length === 0) throw usageError("Say what to change: --rename, --action, --when, --requests with --window, --enable or --disable.");
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallRulesUpdate({ params: { project, rule: await ruleId(project, ref) }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Rule ${res.position}: ${res.name} (${doing(res)} when ${when(res)})${res.enabled ? "" : ", switched off"}.`);
    });
  ctx.supportsDryRun(set);
  helpAfter(set, [`${nd} firewall rules set "block Germany" --disable`, `${nd} firewall rules set 2 --when "country is DE,FR"`, `${nd} firewall rules set "slow the API" --requests 50 --window 60`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], `Fields not given are kept; --when replaces all the conditions. Changing a rule to another action drops its limit; changing one to rate_limit needs --requests and --window. ${who}`);

  const move = rules.command("move").description("Move a rule to another position (1 runs first)")
    .argument("<rule>", "the rule's id, name or position")
    .requiredOption("--to <position>", "the new position, 1 is first")
    .action(async (ref: string, opts: Flags) => {
      const to = whole("--to", opts.to)!;
      const project = await resolveProject(ctx);
      const client = ctx.client();
      const f = await client.firewallGet({ params: { project }, signal: ctx.signal });
      const id = await ruleId(project, ref);
      const order = f.rules.map((r) => r.id).filter((x) => x !== id);
      order.splice(Math.min(to, order.length + 1) - 1, 0, id as FirewallRule["id"]);
      const res = await client.firewallRulesReorder({ params: { project }, body: { order: order as FirewallRule["id"][] }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, describe(res, ctx.out.style));
    });
  ctx.supportsDryRun(move);
  helpAfter(move, [`${nd} firewall rules move "office" --to 1`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation], who);

  const rm = rules.command("rm").description("Delete a rule")
    .argument("<rule>", "the rule's id, name or position")
    .option("--yes", "do not ask first (with no terminal it never asks)")
    .action(async (ref: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const rule = await ruleId(project, ref);
      if (ctx.dryRun) return ctx.out.plan(await ctx.client().firewallRulesDelete({ params: { project, rule }, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the rule ${ref}`, command: `firewall rules rm ${ref}` })) await confirmByName(ctx, { prompt: `Delete the rule ${ref}? Type its name or position to confirm:`, accept: [ref] });
      ctx.out.result(await ctx.client().firewallRulesDelete({ params: { project, rule }, signal: ctx.signal }), `Deleted ${ref}.`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(rm, [`${nd} firewall rules rm "block Germany" --yes`, `${nd} firewall rules rm 3 --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], who);

  const block = fw.command("block").description("The IP block list: addresses and ranges that are always answered 403, before any rule");
  const blockAdd = block.command("add").description("Block an IP address or a range")
    .argument("<ip>", "an address or a range in CIDR form, for example 203.0.113.0/24 or 2001:db8::/32")
    .option("--note <text>", "why")
    .action(async (value: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallBlocksCreate({ params: { project }, body: { value, ...(opts.note && { note: opts.note }) }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Blocked ${res.value}.`);
    });
  ctx.supportsDryRun(blockAdd);
  helpAfter(blockAdd, [`${nd} firewall block add 203.0.113.9`, `${nd} firewall block add 198.51.100.0/24 --note "scanner"`], [exitCodes.usage, exitCodes.forbidden, exitCodes.validation, exitCodes.conflict], `At most ${firewallLimits.blocks} entries. ${who}`);

  const blockRm = block.command("rm").description("Take an address or a range off the block list")
    .argument("<ip>", "the address or range, or the entry's id")
    .action(async (value: string) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallBlocksDelete({ params: { project, block: value }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${value} is no longer blocked.`);
    });
  ctx.supportsDryRun(blockRm);
  helpAfter(blockRm, [`${nd} firewall block rm 203.0.113.9`], [exitCodes.forbidden, exitCodes.notFound], who);

  const attack = fw.command("attack").description("Attack challenge mode: every visitor answers a proof-of-work page first (a pass lasts an hour)")
    .argument("<state>", "on or off")
    .action(async (state: string) => {
      if (state !== "on" && state !== "off") throw usageError(`Say "on" or "off", not "${state}".`);
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallUpdate({ params: { project }, body: { attackChallenge: state === "on" }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, state === "on" ? "Attack challenge mode is on: visitors without a pass answer the challenge first. An allow rule lets a visitor through; API callers that cannot run scripts are turned away." : "Attack challenge mode is off.");
    });
  ctx.supportsDryRun(attack);
  helpAfter(attack, [`${nd} firewall attack on`, `${nd} firewall attack off`], [exitCodes.usage, exitCodes.forbidden, exitCodes.conflict], who);

  const traffic = fw.command("traffic").description("What the firewall did: counts of denied, allowed, challenged and rate-limited requests, and by what decided")
    .option("--range <range>", `${firewallRanges.join(", ")} (default 24h)`)
    .action(async (opts: Flags) => {
      if (opts.range && !(firewallRanges as readonly string[]).includes(opts.range)) throw usageError(`--range must be one of ${firewallRanges.join(", ")}, not "${opts.range}".`);
      const project = await resolveProject(ctx);
      const res = await ctx.client().firewallTraffic({ params: { project }, query: { range: (opts.range ?? "24h") as (typeof firewallRanges)[number] }, signal: ctx.signal });
      const t = res.totals;
      ctx.out.result(res, [
        `Last ${res.range}: ${t.deny} denied, ${t.allow} allowed by a rule, ${t.challenge} challenged, ${t.rateLimit} rate limited.`,
        ...(res.rules.length ? ["", renderTable(["DECIDED BY", "DENIED", "ALLOWED", "CHALLENGED", "RATE LIMITED"], res.rules.map((r) => [r.name ?? `${r.ruleId} (deleted)`, String(r.deny), String(r.allow), String(r.challenge), String(r.rateLimit)]), ctx.out.style)] : []),
      ].join("\n"));
    });
  helpAfter(traffic, [`${nd} firewall traffic`, `${nd} firewall traffic --range 7d --json`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], `Counted by the minute and kept 7 days; the last few seconds may not be in yet. Requests that pass with nothing deciding are not counted (see \`${nd} metrics\`). ${who}`);
}
