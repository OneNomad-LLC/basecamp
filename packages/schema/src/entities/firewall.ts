import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

// A project's firewall (task 10.3, Q-27). Rules run in order on every request to the project's apps: the first rule whose conditions all hold decides (deny, allow, challenge)
// or counts the request against a limit (rate limit) and goes on. The IP block list is checked before the rules, and attack challenge mode after them.

export const firewallFields = ["ip", "country", "path", "method", "host", "user_agent"] as const;
export const firewallOps = ["is", "is_not", "starts_with", "ends_with", "contains"] as const;
export const firewallActions = ["deny", "allow", "challenge", "rate_limit"] as const;
export const firewallRanges = ["1h", "24h", "7d"] as const;
/** Where a request's count is recorded when no rule did it: the block list and attack challenge mode. */
export const FIREWALL_BLOCK_LIST = "block_list";
export const FIREWALL_ATTACK_MODE = "attack_mode";

export const firewallLimits = { rules: 100, blocks: 1000, conditions: 10, values: 50, valueMax: 200, nameMax: 80, noteMax: 200, maxRequests: 100_000, maxWindowSeconds: 3600 } as const;

/** Which operators go with which field: an address or a country is exactly one of the values; a path, host and user agent can be matched in parts. */
export const firewallOpsByField = {
  ip: ["is", "is_not"],
  country: ["is", "is_not"],
  method: ["is", "is_not"],
  host: ["is", "is_not", "ends_with"],
  path: ["is", "is_not", "starts_with", "ends_with", "contains"],
  user_agent: ["is", "is_not", "starts_with", "contains"],
} as const satisfies Record<(typeof firewallFields)[number], readonly (typeof firewallOps)[number][]>;

export const firewallMethods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

const v4 = (t: string): boolean => /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/.test(t);
function v6(t: string): boolean {
  const halves = t.split("::");
  if (halves.length > 2) return false;
  const groups = halves.flatMap((h) => (h === "" ? [] : h.split(":")));
  const last = groups.at(-1);
  const tail = last !== undefined && last.includes(".");
  if (tail && !v4(last)) return false;
  const words = tail ? groups.slice(0, -1) : groups;
  if (!words.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return false;
  const size = words.length + (tail ? 2 : 0);
  return halves.length === 2 ? size < 8 : size === 8;
}

/** An IPv4 or IPv6 address, or a range in CIDR form (`203.0.113.0/24`). Returns the text a rule keeps (lower case; a range's prefix as a number), or null. No Node imports: the dashboard uses this too. */
export function parseAddressOrRange(text: string): string | null {
  const t = text.trim();
  const slash = t.indexOf("/");
  const addr = (slash < 0 ? t : t.slice(0, slash)).toLowerCase();
  const four = v4(addr);
  if (!four && !v6(addr)) return null;
  if (slash < 0) return addr;
  const bits = t.slice(slash + 1);
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > (four ? 32 : 128)) return null;
  return `${addr}/${Number(bits)}`;
}

export const firewallConditionSchema = z.object({
  field: z.enum(firewallFields).describe("`ip` (the visitor's address; an address or a range such as `203.0.113.0/24`), `country` (two-letter code, for example `NL`), `path` (without the query string), `method`, `host` (the address the visitor used), `user_agent`."),
  op: z.enum(firewallOps).describe("`is` (any of the values), `is_not` (none of them), `starts_with`, `ends_with`, `contains` (any of the values). Which go with which field: ip, country and method take `is` and `is_not`; host adds `ends_with`; path takes all five; user_agent takes `is`, `is_not`, `starts_with` and `contains`. A path is compared as sent; the rest ignore case (a country or method as upper case)."),
  values: z.array(z.string().min(1).max(firewallLimits.valueMax)).min(1).max(firewallLimits.values),
}).superRefine((c, ctx) => {
  if (!(firewallOpsByField[c.field] as readonly string[]).includes(c.op)) ctx.addIssue({ code: "custom", path: ["op"], message: `A ${c.field} condition takes ${firewallOpsByField[c.field].join(", ")}, not ${c.op}.` });
  c.values.forEach((v, i) => {
    const bad = (message: string) => ctx.addIssue({ code: "custom", path: ["values", i], message });
    if (c.field === "ip" && !parseAddressOrRange(v)) bad(`${v} is not an IP address or a range such as 203.0.113.0/24.`);
    if (c.field === "country" && !/^[A-Za-z]{2}$/.test(v)) bad(`${v} is not a two-letter country code.`);
    if (c.field === "method" && !(firewallMethods as readonly string[]).includes(v.toUpperCase())) bad(`${v} is not one of ${firewallMethods.join(", ")}.`);
    if (c.field === "path" && !v.startsWith("/") && c.op !== "contains" && c.op !== "ends_with") bad("A path starts with a slash.");
  });
}).meta({ id: "FirewallCondition" });
export type FirewallCondition = z.infer<typeof firewallConditionSchema>;

export const firewallRateLimitSchema = z.object({
  requests: z.number().int().min(1).max(firewallLimits.maxRequests).describe("How many requests one address may make in a window."),
  windowSeconds: z.number().int().min(1).max(firewallLimits.maxWindowSeconds).describe("The window, in seconds. Past the limit a visitor gets 429 with `Retry-After`."),
}).meta({ id: "FirewallRateLimit" });
export type FirewallRateLimit = z.infer<typeof firewallRateLimitSchema>;

export const firewallRuleSchema = z.object({
  id: idSchema(idPrefixes.firewallRule),
  name: z.string().min(1).max(firewallLimits.nameMax),
  enabled: z.boolean(),
  position: z.number().int().describe("1 is first. Rules run in this order."),
  action: openEnum(firewallActions).describe("`deny` (403), `allow` (let through, and skip the rules after it and attack challenge mode), `challenge` (the proof-of-work page; a visitor who passed it goes on), `rate_limit` (count the request; past the limit, 429; under it, go on to the next rule)."),
  conditions: z.array(firewallConditionSchema).describe("All of them must hold. None: the rule matches every request."),
  rateLimit: firewallRateLimitSchema.nullable().describe("Set for a `rate_limit` rule, null for the others."),
  createdAt: timestamp,
  updatedAt: timestamp,
}).meta({ id: "FirewallRule" });
export type FirewallRule = z.infer<typeof firewallRuleSchema>;

export const firewallBlockSchema = z.object({
  id: idSchema(idPrefixes.firewallBlock),
  value: z.string().describe("An IP address or a range in CIDR form."),
  note: z.string().max(firewallLimits.noteMax),
  createdAt: timestamp,
}).meta({ id: "FirewallBlock" });
export type FirewallBlock = z.infer<typeof firewallBlockSchema>;

export const firewallSchema = z.object({
  attackChallenge: z.boolean().describe("Attack challenge mode: every visitor without a valid pass answers a proof-of-work page first (a pass lasts an hour)."),
  rules: z.array(firewallRuleSchema),
  blocked: z.array(firewallBlockSchema),
  limits: z.object({ rules: z.number().int(), blocks: z.number().int() }),
  active: z.boolean().describe("Whether this server can enforce it now: false when the server has no edge gate (an install from before it)."),
}).meta({ id: "Firewall" });
export type Firewall = z.infer<typeof firewallSchema>;

const ruleBody = {
  name: z.string().min(1).max(firewallLimits.nameMax),
  action: z.enum(firewallActions),
  conditions: z.array(firewallConditionSchema).max(firewallLimits.conditions),
  rateLimit: firewallRateLimitSchema.nullable().optional(),
  enabled: z.boolean().optional(),
};
export const createFirewallRuleInputSchema = z.object({
  ...ruleBody,
  position: z.number().int().min(1).optional().describe("Where to put it (1 is first). Default: last."),
}).superRefine(needsRateLimit).meta({ id: "CreateFirewallRuleInput" });
export const updateFirewallRuleInputSchema = z.object({
  name: ruleBody.name.optional(),
  action: ruleBody.action.optional(),
  conditions: ruleBody.conditions.optional(),
  rateLimit: ruleBody.rateLimit,
  enabled: ruleBody.enabled,
}).meta({ id: "UpdateFirewallRuleInput" });
export const reorderFirewallRulesInputSchema = z.object({
  order: z.array(idSchema(idPrefixes.firewallRule)).min(1).max(firewallLimits.rules).describe("Every rule's id, in the order they should run."),
}).meta({ id: "ReorderFirewallRulesInput" });
export const createFirewallBlockInputSchema = z.object({
  value: z.string().min(1).max(60).refine((v) => parseAddressOrRange(v) !== null, "Not an IP address or a range such as 203.0.113.0/24."),
  note: z.string().max(firewallLimits.noteMax).optional(),
}).meta({ id: "CreateFirewallBlockInput" });
export const updateFirewallInputSchema = z.object({
  attackChallenge: z.boolean().optional(),
}).meta({ id: "UpdateFirewallInput" });

/** A rate limit rule needs its limit, and no other action has one. */
function needsRateLimit(b: { action: string; rateLimit?: unknown }, ctx: z.RefinementCtx): void {
  if (b.action === "rate_limit" && !b.rateLimit) ctx.addIssue({ code: "custom", path: ["rateLimit"], message: "A rate limit rule needs `rateLimit`: requests and windowSeconds." });
  if (b.action !== "rate_limit" && b.rateLimit) ctx.addIssue({ code: "custom", path: ["rateLimit"], message: "Only a rate limit rule has a limit." });
}

export const firewallTrafficQuerySchema = z.object({ range: z.enum(firewallRanges).default("24h").describe("`1h` (by the minute), `24h` and `7d` (by the hour). Counts are kept 7 days.") });
export const firewallCountsSchema = z.object({ deny: z.number().int(), allow: z.number().int(), challenge: z.number().int(), rateLimit: z.number().int() });
export const firewallTrafficSchema = z.object({
  range: z.enum(firewallRanges),
  from: timestamp,
  to: timestamp,
  step: z.enum(["minute", "hour"]),
  series: z.array(firewallCountsSchema.extend({ at: timestamp })).describe("Oldest first, one entry per step, empty steps included."),
  rules: z.array(firewallCountsSchema.extend({
    ruleId: z.string().describe("A rule's id, or `block_list` or `attack_mode`. A rule since deleted keeps its counts."),
    name: z.string().nullable().describe("The rule's name; null for a deleted rule."),
    total: z.number().int(),
  })).describe("The same counts by what decided, busiest first."),
  totals: firewallCountsSchema,
}).meta({ id: "FirewallTraffic" });
export type FirewallTraffic = z.infer<typeof firewallTrafficSchema>;
