import { z } from "zod";
import {
  createFirewallBlockInputSchema, createFirewallRuleInputSchema, firewallBlockSchema, firewallRuleSchema, firewallSchema, firewallTrafficQuerySchema, firewallTrafficSchema,
  reorderFirewallRulesInputSchema, updateFirewallInputSchema, updateFirewallRuleInputSchema,
} from "../entities/firewall.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { projectParams } from "./projects.ts";

// A project's firewall (task 10.3, Q-27). It covers every address of the project's apps (production, previews, custom domains) and runs at the edge, before deployment
// protection. A project's admins change it; any member may read it. A token needs `deploy`.

const base = "/v1/projects/{project}/firewall";
const ruleParams = projectParams.extend({ rule: z.string().min(1).max(100).describe("The rule's id (`fwr_...`).") });
const blockParams = projectParams.extend({ block: z.string().min(1).max(100).describe("The entry's id (`fwb_...`) or its address or range.") });
const who = "Needs the project admin role and a token with `deploy`.";
const gate = "Refused with `gate_unavailable` when this server has no edge gate (an install from before it: run the upgrade).";

export const get = defineRoute({
  operationId: "firewallGet", method: "GET", path: base, access: access.scope("deploy"), params: projectParams, response: firewallSchema,
  summary: "A project's firewall: its rules in the order they run, the IP block list, and whether attack challenge mode is on. Any member may read it; a token needs `deploy`.",
});
export const update = defineRoute({
  operationId: "firewallUpdate", method: "PATCH", path: base, access: access.scope("deploy"), params: projectParams, body: updateFirewallInputSchema, response: firewallSchema, errors: ["conflict"],
  summary: `Switch attack challenge mode on or off: while it is on, every visitor to the project's addresses answers a proof-of-work page first (a pass lasts an hour), unless a rule lets them through. ${gate} ${who}`,
});
export const rulesCreate = defineRoute({
  operationId: "firewallRulesCreate", method: "POST", path: `${base}/rules`, access: access.scope("deploy"), params: projectParams, body: createFirewallRuleInputSchema, successStatus: 201, response: firewallRuleSchema, errors: ["conflict"],
  summary: `Add a rule. Rules run in order and the first whose conditions all hold decides: \`deny\` (403), \`allow\` (let through, skip the rest), \`challenge\` (proof-of-work page) or \`rate_limit\` (past \`requests\` per \`windowSeconds\` from one address, 429 with Retry-After; under the limit the next rule is tried). It goes last unless \`position\` says otherwise. At most 100 per project. ${gate} ${who}`,
});
export const rulesUpdate = defineRoute({
  operationId: "firewallRulesUpdate", method: "PATCH", path: `${base}/rules/{rule}`, access: access.scope("deploy"), params: ruleParams, body: updateFirewallRuleInputSchema, response: firewallRuleSchema, errors: ["conflict"],
  summary: `Change a rule's name, action, conditions or limit, or switch it off or on. Fields left out are kept; \`conditions\` replaces the list. ${gate} ${who}`,
});
export const rulesDelete = defineRoute({
  operationId: "firewallRulesDelete", method: "DELETE", path: `${base}/rules/{rule}`, access: access.scope("deploy"), params: ruleParams, response: deleted(idPrefixes.firewallRule, "DeletedFirewallRule"),
  summary: `Delete a rule. Its past counts are kept for their seven days. ${who}`,
});
export const rulesReorder = defineRoute({
  operationId: "firewallRulesReorder", method: "POST", path: `${base}/rules/order`, access: access.scope("deploy"), params: projectParams, body: reorderFirewallRulesInputSchema, response: firewallSchema, errors: ["conflict"],
  summary: `Put the rules in a new order: the body lists every rule's id, first to run first. ${who}`,
});
export const blocksCreate = defineRoute({
  operationId: "firewallBlocksCreate", method: "POST", path: `${base}/blocks`, access: access.scope("deploy"), params: projectParams, body: createFirewallBlockInputSchema, successStatus: 201, response: firewallBlockSchema, errors: ["conflict"],
  summary: `Block an IP address or a range in CIDR form (\`203.0.113.0/24\`, \`2001:db8::/32\`): every request from it is answered 403, before any rule. At most 1000 per project. ${gate} ${who}`,
});
export const blocksDelete = defineRoute({
  operationId: "firewallBlocksDelete", method: "DELETE", path: `${base}/blocks/{block}`, access: access.scope("deploy"), params: blockParams, response: deleted(idPrefixes.firewallBlock, "DeletedFirewallBlock"),
  summary: `Take an address or a range off the block list. ${who}`,
});
export const traffic = defineRoute({
  operationId: "firewallTraffic", method: "GET", path: `${base}/traffic`, access: access.scope("deploy"), params: projectParams, query: firewallTrafficQuerySchema, response: firewallTrafficSchema,
  summary: "What the firewall did over the last hour, day or week: counts of denied, allowed, challenged and rate-limited requests over time, and the same counts by what decided (each rule, the block list, attack challenge mode). Counted by the minute and kept 7 days. Any member may read it.",
});
