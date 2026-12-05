import { createFirewallBlockInputSchema, firewallActions, firewallConditionSchema, firewallLimits, firewallRanges, firewallRateLimitSchema, type Firewall, type FirewallRule } from "@onenomad/schema/entities/firewall";
import { z } from "zod";
import { project, tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// A project's firewall (task 10.3): ordered rules, an IP block list and attack challenge mode. A project's admins change it; a member may read it. A token needs `deploy`.
const rule = z.string().min(1).describe("The rule's id (`fwr_...`), from get_firewall.");
const conditions = z.array(firewallConditionSchema).max(firewallLimits.conditions).describe("All must hold; an empty list matches every request. `{ field, op, values }`: fields `ip` (address or CIDR range), `country` (two-letter code), `path`, `method`, `host`, `user_agent`; ops `is` and `is_not` (any of / none of the values), `starts_with`, `ends_with`, `contains` (not every field takes every op: ip, country and method take is and is_not; host adds ends_with; user_agent takes is, is_not, starts_with, contains).");
const action = z.enum(firewallActions).describe("`deny` (403), `allow` (let through and skip the rules after it and attack challenge mode), `challenge` (a proof-of-work page; a visitor who passed it goes on), `rate_limit` (needs `rate_limit`: past the limit 429 with Retry-After; under it, the next rule is tried).");
const rateLimit = firewallRateLimitSchema.describe("`{ requests, windowSeconds }`: how many requests one address may make in a window.");
const gate = "Refused (conflict `gate_unavailable`) when the server was installed before the edge gate; it must be upgraded first.";
const admin = "Needs the project admin role and the `deploy` scope.";

const doing = (r: FirewallRule): string => (r.action === "rate_limit" && r.rateLimit ? `rate limit ${r.rateLimit.requests} per ${r.rateLimit.windowSeconds}s` : r.action);
const when = (r: FirewallRule): string => (r.conditions.length ? r.conditions.map((c) => `${c.field} ${c.op.replace("_", " ")} ${c.values.join(", ")}`).join(" and ") : "every request");
const ruleLine = (r: FirewallRule): string => `${r.position}. ${r.name} [${r.id}]: ${doing(r)} when ${when(r)}${r.enabled ? "" : " (switched off)"}`;
const firewallText = (f: Firewall): string => [
  `Attack challenge mode ${f.attackChallenge ? "on" : "off"}; ${plural(f.rules.length, "rule")} (at most ${f.limits.rules}); ${plural(f.blocked.length, "blocked address or range", )}${f.blocked.length ? `: ${f.blocked.map((b) => b.value).join(", ")}` : ""}.${f.active ? "" : " This server has no edge gate: nothing is enforced until it is upgraded."}`,
  ...f.rules.map(ruleLine),
].join("\n");

export const firewallTools: ToolDef[] = [
  tool({
    name: "get_firewall", title: "Show a project's firewall", ops: ["firewallGet"], input: z.object({ project }),
    description: "A project's firewall: its rules in the order they run (the first whose conditions all hold decides), the IP block list (checked before the rules), and whether attack challenge mode is on (after the rules). It covers every address of the project's apps. `active` is false on a server with no edge gate. Needs the `deploy` scope. Returns `{ attackChallenge, rules, blocked, limits, active }`.",
    run: async (a, { client, signal }) => { const f = await client.firewallGet({ params: { project: a.project }, signal }); return read(f, firewallText(f)); },
  }),
  tool({
    name: "get_firewall_traffic", title: "Show what a project's firewall did", ops: ["firewallTraffic"], input: z.object({ project, range: z.enum(firewallRanges).optional().describe("`1h` (by the minute), `24h` (default) or `7d` (by the hour).") }),
    description: "Counts of denied, allowed, challenged and rate-limited requests over the last hour, day or week, over time and by what decided (each rule, the block list, attack challenge mode). Requests that pass with nothing deciding are not counted. Counted by the minute and kept 7 days; the last few seconds may be missing. Needs the `deploy` scope.",
    run: async (a, { client, signal }) => {
      const t = await client.firewallTraffic({ params: { project: a.project }, ...(a.range && { query: { range: a.range } }), signal });
      return read(t, `Last ${t.range}: ${t.totals.deny} denied, ${t.totals.allow} allowed by a rule, ${t.totals.challenge} challenged, ${t.totals.rateLimit} rate limited.${t.rules.map((r) => `\n${r.name ?? `${r.ruleId} (deleted)`}: ${r.total}`).join("")}`);
    },
  }),
  tool({
    name: "add_firewall_rule", title: "Add a firewall rule", ops: ["firewallRulesCreate"],
    input: z.object({ project, name: z.string().min(1).max(firewallLimits.nameMax), action, conditions, rate_limit: rateLimit.optional(), position: z.number().int().min(1).optional().describe("Where in the order (1 runs first). Default: last. An `allow` rule for a trusted address belongs above the rules it should override."), enabled: z.boolean().optional().describe("Default true; false adds it switched off.") }),
    description: `Add a firewall rule. Rules run in order; the first whose conditions all hold decides. A rule that denies or challenges can lock visitors out of the project's apps, so call with \`dry_run: true\` first and keep an \`allow\` rule above it for the address of whoever is administering. At most ${firewallLimits.rules} rules. ${gate} ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallRulesCreate({ params: { project: a.project }, body: { name: a.name, action: a.action, conditions: a.conditions, ...dropUndefined({ rateLimit: a.rate_limit, position: a.position, enabled: a.enabled }) }, dryRun: dry(a), signal }), (r) => `Added ${ruleLine(r)}.`),
  }),
  tool({
    name: "update_firewall_rule", title: "Change a firewall rule", ops: ["firewallRulesUpdate"], idempotent: true,
    input: z.object({ project, rule, name: z.string().min(1).max(firewallLimits.nameMax).optional(), action: action.optional(), conditions: conditions.optional().describe("Replaces all the rule's conditions."), rate_limit: rateLimit.nullable().optional(), enabled: z.boolean().optional().describe("false switches it off and keeps it; true switches it on.") }),
    description: `Change a rule's name, action, conditions or limit, or switch it off or on. Fields left out are kept. Changing a rule to another action drops its limit; changing it to rate_limit needs \`rate_limit\`. To move it use reorder_firewall_rules. Call with \`dry_run: true\` first. ${gate} ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallRulesUpdate({ params: { project: a.project, rule: a.rule }, body: dropUndefined({ name: a.name, action: a.action, conditions: a.conditions, rateLimit: a.rate_limit, enabled: a.enabled }), dryRun: dry(a), signal }), (r) => `Updated ${ruleLine(r)}.`),
  }),
  tool({
    name: "remove_firewall_rule", title: "Delete a firewall rule", ops: ["firewallRulesDelete"], destructive: true, idempotent: true, input: z.object({ project, rule }),
    description: `Delete a rule. Its past counts stay for their seven days. Prefer update_firewall_rule with \`enabled: false\` if it may be wanted again. Call with \`dry_run: true\` first. ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallRulesDelete({ params: { project: a.project, rule: a.rule }, dryRun: dry(a), signal }), () => `Deleted the rule ${a.rule}.`),
  }),
  tool({
    name: "reorder_firewall_rules", title: "Put a project's firewall rules in a new order", ops: ["firewallRulesReorder"], idempotent: true,
    input: z.object({ project, order: z.array(z.string().min(1)).min(1).describe("Every rule's id from get_firewall, in the order they should run (first runs first). All of them, once each.") }),
    description: `Put the rules in a new order. The order decides which rule wins, so call with \`dry_run: true\` first. ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallRulesReorder({ params: { project: a.project }, body: { order: a.order as FirewallRule["id"][] }, dryRun: dry(a), signal }), (f) => `New order:\n${f.rules.map(ruleLine).join("\n")}`),
  }),
  tool({
    name: "block_ip", title: "Block an IP address or range", ops: ["firewallBlocksCreate"],
    input: z.object({ project, value: createFirewallBlockInputSchema.shape.value.describe("An IPv4 or IPv6 address, or a range in CIDR form (`203.0.113.0/24`)."), note: z.string().max(firewallLimits.noteMax).optional().describe("Why.") }),
    description: `Put an address or range on the project's block list: every request from it is answered 403, before any rule (an allow rule does not override the list). A wide range can lock out real visitors, so call with \`dry_run: true\` first. At most ${firewallLimits.blocks} entries. ${gate} ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallBlocksCreate({ params: { project: a.project }, body: { value: a.value, ...(a.note && { note: a.note }) }, dryRun: dry(a), signal }), (b) => `Blocked ${b.value}.`),
  }),
  tool({
    name: "unblock_ip", title: "Take an IP address or range off the block list", ops: ["firewallBlocksDelete"], destructive: true, idempotent: true,
    input: z.object({ project, value: z.string().min(1).describe("The address or range as it is on the list, or the entry's id (`fwb_...`).") }),
    description: `Take an entry off the block list. Call with \`dry_run: true\` first. ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallBlocksDelete({ params: { project: a.project, block: a.value }, dryRun: dry(a), signal }), () => `${a.value} is no longer blocked.`),
  }),
  tool({
    name: "set_attack_challenge_mode", title: "Switch attack challenge mode on or off", ops: ["firewallUpdate"], idempotent: true,
    input: z.object({ project, enabled: z.boolean().describe("true: every visitor without a pass answers a proof-of-work page first (a pass lasts an hour). false: back to the rules alone.") }),
    description: `Switch attack challenge mode for a project. While on, browsers pass the check by themselves in a moment, but an API client or a crawler that cannot run scripts is turned away; an \`allow\` rule above lets a trusted address through. Call with \`dry_run: true\` first. ${gate} ${admin}`,
    run: async (a, { client, signal }) => written(await client.firewallUpdate({ params: { project: a.project }, body: { attackChallenge: a.enabled }, dryRun: dry(a), signal }), (f) => `Attack challenge mode is ${f.attackChallenge ? "on" : "off"}.`),
  }),
];
