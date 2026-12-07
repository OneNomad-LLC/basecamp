import { asc, eq, inArray, notInArray } from "drizzle-orm";
import { isWildcard } from "@onenomad/schema/entities/domain";
import type { FirewallRule } from "@onenomad/schema/entities/firewall";
import type { DbOrTx } from "../db/client.ts";
import { app, domain, environment, firewallBlock, firewallRule, firewallSetting, project, server } from "../db/schema.ts";
import { hostnameColumns, hostnameOf } from "../proxy/address.ts";
import { compilePolicy, type ProjectPolicy } from "./engine.ts";

/** What the gate keeps in memory (task 10.3): for each project that has anything switched on, its compiled policy, and which hosts are its apps'. */
export interface FirewallState {
  policies: ReadonlyMap<string, ProjectPolicy>;
  /** Host name (lower case) to project id: every address an app of such a project is served on, previews and custom domains included. A custom domain of any other project is there as `null`: it is not covered, and a wildcard of these projects must not cover it (see `byHost`). */
  hosts: ReadonlyMap<string, string | null>;
  /** The apps of those projects: what the gate tells Caddy to ask about. */
  appIds: ReadonlySet<string>;
}

export const emptyState: FirewallState = { policies: new Map(), hosts: new Map(), appIds: new Set() };

/** Reads every project's firewall and works out which addresses it covers. Called when the server starts and after a change (`policyChanged`). */
export async function loadFirewallState(db: DbOrTx): Promise<FirewallState> {
  const [rules, blocks, settings] = await Promise.all([
    db.select().from(firewallRule).where(eq(firewallRule.enabled, true)).orderBy(asc(firewallRule.projectId), asc(firewallRule.position)),
    db.select({ projectId: firewallBlock.projectId, value: firewallBlock.value }).from(firewallBlock),
    db.select({ projectId: firewallSetting.projectId, on: firewallSetting.attackChallenge }).from(firewallSetting).where(eq(firewallSetting.attackChallenge, true)),
  ]);
  const ids = new Set([...rules.map((r) => r.projectId), ...blocks.map((b) => b.projectId), ...settings.map((s) => s.projectId)]);
  if (ids.size === 0) return emptyState;
  const list = [...ids];
  const policies = new Map<string, ProjectPolicy>();
  for (const id of list) {
    policies.set(id, compilePolicy({
      projectId: id,
      rules: rules.filter((r) => r.projectId === id).map((r) => ({ id: r.id, name: r.name, enabled: true, action: r.action, conditions: r.conditions, rateLimit: r.rateLimit })) as Pick<FirewallRule, "id" | "name" | "enabled" | "action" | "conditions" | "rateLimit">[],
      blocked: blocks.filter((b) => b.projectId === id).map((b) => b.value),
      attackChallenge: settings.some((s) => s.projectId === id),
    }));
  }
  const addresses = await db.select({ ...hostnameColumns, appId: app.id, projectId: app.projectId }).from(app)
    .innerJoin(project, eq(project.id, app.projectId)).innerJoin(server, eq(server.id, app.serverId)).innerJoin(environment, eq(environment.appId, app.id))
    .where(inArray(app.projectId, list));
  const custom = await db.select({ hostname: domain.hostname, appId: app.id, projectId: app.projectId }).from(domain).innerJoin(app, eq(app.id, domain.appId)).where(inArray(app.projectId, list));
  const hosts = new Map<string, string | null>();
  const appIds = new Set<string>();
  for (const a of addresses) {
    appIds.add(a.appId);
    try { hosts.set(hostnameOf(a).toLowerCase(), a.projectId); } catch { /* a server with no address has no automatic address; its custom domains below still count */ }
  }
  for (const c of custom) { appIds.add(c.appId); hosts.set(c.hostname.toLowerCase(), c.projectId); }
  const others = await db.select({ hostname: domain.hostname }).from(domain).innerJoin(app, eq(app.id, domain.appId)).where(notInArray(app.projectId, list));
  for (const o of others) if (!isWildcard(o.hostname)) hosts.set(o.hostname.toLowerCase(), null);
  // An app with no environment yet has no address, but is still the project's: its routes are gated once it has one.
  for (const a of await db.select({ id: app.id }).from(app).where(inArray(app.projectId, list))) appIds.add(a.id);
  return { policies, hosts, appIds };
}
