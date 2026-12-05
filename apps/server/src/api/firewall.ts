import { and, asc, count, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import {
  FIREWALL_ATTACK_MODE, FIREWALL_BLOCK_LIST, firewallLimits, parseAddressOrRange, type Firewall, type FirewallBlock, type FirewallRateLimit, type FirewallRule, type FirewallTraffic,
} from "@onenomad/schema/entities/firewall";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes, type AnyRoute } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { DbOrTx } from "../db/client.ts";
import { firewallBlock, firewallCount, firewallRule, firewallSetting } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { policyChanged } from "../gate/index.ts";
import { findProject, type ProjectRow } from "../projects/lookup.ts";
import { gateAvailable } from "../proxy/caddy.ts";

// A project's firewall (task 10.3, Q-27). The rows are the policy; the gate (gate/firewall.ts) reads them into memory, and every change here ends by telling it (`policyChanged`),
// which also puts the gate in front of the project's apps in Caddy (or takes it away when nothing is left switched on). Counts come from firewall_count (firewall/counts.ts).

type C = Ctx<AnyRoute>;
type RuleRow = typeof firewallRule.$inferSelect;
const iso = (d: Date): string => d.toISOString();
const notFound = () => new ApiException(apiError("not_found"));
const conflict = (reason: ConflictReason, message: string, hint: string, details: Record<string, unknown> = {}) => new ApiException(apiError("conflict", { reason, ...details }, { message, hint }));
const json = (o: Record<string, unknown>) => JSON.parse(JSON.stringify(o)) as Record<string, never>;

/** Switching anything on needs the gate: Caddy cannot ask the server about requests on an install from before it. */
function requireGate(): void {
  if (!gateAvailable()) throw conflict("gate_unavailable", "This server cannot enforce a firewall yet: it was installed before the edge gate.", "Upgrade the server (the installer's upgrade), then try again.");
}

const toRule = (r: RuleRow): FirewallRule => ({
  id: r.id as FirewallRule["id"], name: r.name, enabled: r.enabled, position: r.position, action: r.action, conditions: r.conditions, rateLimit: r.rateLimit ?? null, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
});
const toBlock = (b: typeof firewallBlock.$inferSelect): FirewallBlock => ({ id: b.id as FirewallBlock["id"], value: b.value, note: b.note, createdAt: iso(b.createdAt) });

async function view(db: DbOrTx, projectId: string): Promise<Firewall> {
  const [rules, blocks, [setting]] = await Promise.all([
    db.select().from(firewallRule).where(eq(firewallRule.projectId, projectId)).orderBy(asc(firewallRule.position)),
    db.select().from(firewallBlock).where(eq(firewallBlock.projectId, projectId)).orderBy(asc(firewallBlock.createdAt), asc(firewallBlock.id)),
    db.select().from(firewallSetting).where(eq(firewallSetting.projectId, projectId)),
  ]);
  return { attackChallenge: setting?.attackChallenge ?? false, rules: rules.map(toRule), blocked: blocks.map(toBlock), limits: { rules: firewallLimits.rules, blocks: firewallLimits.blocks }, active: gateAvailable() };
}

/** The project and the caller, authorised before anything is read or written. */
async function open(ctx: Pick<C, "deps" | "principal" | "authorize"> & { params: { project: string } }): Promise<ProjectRow> {
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
  await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
  return proj;
}

async function findRule(db: DbOrTx, proj: ProjectRow, ref: string): Promise<RuleRow> {
  const [row] = await db.select().from(firewallRule).where(and(eq(firewallRule.projectId, proj.id), eq(firewallRule.id, ref)));
  if (!row) throw notFound();
  return row;
}

/** Tells the gate to read the policy again. The change is saved either way: a Caddy that cannot be reached is repaired by the next change or restart. */
async function applied(ctx: C): Promise<void> {
  await policyChanged().catch((e: unknown) => ctx.deps.log?.warn({ reason: e instanceof Error ? e.message : String(e) }, "Saved a firewall change, but the gate could not be put in front of the routes; it is tried again at the next change."));
}

const audit = (ctx: C, proj: ProjectRow, action: keyof typeof routeAuditAction, target: { type: string; id: string }, detail: Record<string, unknown>) =>
  (tx: DbOrTx) => recordAudit(tx, { by: ctx.principal!, action: routeAuditAction[action]!, target, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: json({ project: proj.slug, ...detail }) });

/** What a rule's conditions say, in a line, for the audit trail and the plans: never more than the conditions themselves hold. */
const describeConditions = (r: Pick<FirewallRule, "conditions">): string => (r.conditions.length ? r.conditions.map((c) => `${c.field} ${c.op.replace("_", " ")} ${c.values.join(", ")}`).join(" and ") : "every request");

function checkLimit(action: string, rateLimit: FirewallRateLimit | null | undefined): FirewallRateLimit | null {
  if (action === "rate_limit" && !rateLimit) throw validationFailed([{ in: "body", path: "rateLimit", message: "A rate limit rule needs `rateLimit`: requests and windowSeconds." }]);
  return action === "rate_limit" ? rateLimit! : null;
}

const STEP = { "1h": { step: "minute" as const, ms: 60_000, count: 60 }, "24h": { step: "hour" as const, ms: 3_600_000, count: 24 }, "7d": { step: "hour" as const, ms: 3_600_000, count: 168 } };
const keyOfAction: Record<string, "deny" | "allow" | "challenge" | "rateLimit" | undefined> = { deny: "deny", allow: "allow", challenge: "challenge", rate_limit: "rateLimit" };
const zero = () => ({ deny: 0, allow: 0, challenge: 0, rateLimit: 0 });

export default (handle: Registrar) => {
  handle(routes.firewallGet, async (ctx) => view(ctx.deps.db, (await open(ctx)).id));

  handle(routes.firewallUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const b = ctx.body;
    const [current] = await db.select().from(firewallSetting).where(eq(firewallSetting.projectId, proj.id));
    const next = b.attackChallenge ?? current?.attackChallenge ?? false;
    if (next && !current?.attackChallenge) requireGate();
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would switch attack challenge mode ${next ? "on" : "off"} for ${proj.slug}.`,
        wouldDo: [{ action: next ? "switch on attack challenge mode" : "switch off attack challenge mode", target: proj.slug }],
        warnings: next ? ["Every visitor without a pass answers a proof-of-work page first, apart from those a rule allows. A client that cannot run scripts (an API caller) is turned away."] : [],
      });
    }
    await db.transaction(async (tx) => {
      await tx.insert(firewallSetting).values({ projectId: proj.id, organisationId: proj.organisationId, attackChallenge: next, updatedAt: clock() })
        .onConflictDoUpdate({ target: firewallSetting.projectId, set: { attackChallenge: next, updatedAt: clock() } });
      await audit(ctx, proj, "firewallUpdate", { type: "project", id: proj.id }, { attackChallenge: next })(tx);
    });
    await applied(ctx);
    return view(db, proj.id);
  });

  handle(routes.firewallRulesCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const b = ctx.body;
    const enabled = b.enabled ?? true;
    const rateLimit = checkLimit(b.action, b.rateLimit);
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(firewallRule).where(eq(firewallRule.projectId, proj.id));
    if (n >= firewallLimits.rules) throw conflict("firewall_limit", `This project already has ${n} rules, the most it can have.`, "Delete a rule you no longer use.", { limit: firewallLimits.rules });
    if (enabled) requireGate();
    const position = Math.min(b.position ?? n + 1, n + 1);
    const detail = { name: b.name, action: b.action, position, enabled, when: describeConditions({ conditions: b.conditions }), rateLimit };
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would add the ${b.action} rule "${b.name}" to ${proj.slug} at position ${position}, for ${describeConditions({ conditions: b.conditions })}.`, wouldDo: [{ action: "add firewall rule", target: `${proj.slug}/${b.name}`, detail: json(detail) }], warnings: [] });
    }
    const now = clock();
    const id = newId(idPrefixes.firewallRule);
    const row = await db.transaction(async (tx) => {
      await tx.update(firewallRule).set({ position: sql`${firewallRule.position} + 1` }).where(and(eq(firewallRule.projectId, proj.id), gte(firewallRule.position, position)));
      const [saved] = await tx.insert(firewallRule).values({ id, organisationId: proj.organisationId, projectId: proj.id, position, name: b.name, enabled, action: b.action, conditions: b.conditions, rateLimit, createdAt: now, updatedAt: now }).returning();
      await audit(ctx, proj, "firewallRulesCreate", { type: "firewall_rule", id }, detail)(tx);
      return saved!;
    });
    await applied(ctx);
    return toRule(row);
  });

  handle(routes.firewallRulesUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const row = await findRule(db, proj, ctx.params.rule);
    const b = ctx.body;
    const action = b.action ?? row.action;
    const rateLimit = checkLimit(action, b.rateLimit !== undefined ? b.rateLimit : action === row.action ? row.rateLimit : null);
    if (b.rateLimit && action !== "rate_limit") throw validationFailed([{ in: "body", path: "rateLimit", message: "Only a rate limit rule has a limit." }]);
    const next = { name: b.name ?? row.name, enabled: b.enabled ?? row.enabled, action, conditions: b.conditions ?? row.conditions, rateLimit };
    if (next.enabled && !row.enabled) requireGate();
    const changed = (["name", "enabled", "action", "conditions", "rateLimit"] as const).filter((k) => b[k] !== undefined);
    const detail = { name: next.name, changed, enabled: next.enabled, action, when: describeConditions(next) };
    if (ctx.dryRun) return ctx.plan({ summary: `Would change the rule "${row.name}" of ${proj.slug}${changed.length ? `: ${changed.join(", ")}` : " (nothing differs)"}.`, wouldDo: [{ action: "update firewall rule", target: `${proj.slug}/${row.name}`, detail: json(detail) }], warnings: [] });
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.update(firewallRule).set({ ...next, updatedAt: clock() }).where(eq(firewallRule.id, row.id)).returning();
      await audit(ctx, proj, "firewallRulesUpdate", { type: "firewall_rule", id: row.id }, detail)(tx);
      return r!;
    });
    await applied(ctx);
    return toRule(saved);
  });

  handle(routes.firewallRulesDelete, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await open(ctx);
    const row = await findRule(db, proj, ctx.params.rule);
    if (ctx.dryRun) return ctx.plan({ summary: `Would delete the rule "${row.name}" of ${proj.slug}.`, wouldDo: [{ action: "delete firewall rule", target: `${proj.slug}/${row.name}` }], warnings: [] });
    await db.transaction(async (tx) => {
      await tx.delete(firewallRule).where(eq(firewallRule.id, row.id));
      await tx.update(firewallRule).set({ position: sql`${firewallRule.position} - 1` }).where(and(eq(firewallRule.projectId, proj.id), sql`${firewallRule.position} > ${row.position}`));
      await audit(ctx, proj, "firewallRulesDelete", { type: "firewall_rule", id: row.id }, { name: row.name, action: row.action })(tx);
    });
    await applied(ctx);
    return { id: row.id as FirewallRule["id"], deleted: true as const };
  });

  handle(routes.firewallRulesReorder, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const order = ctx.body.order;
    const rules = await db.select({ id: firewallRule.id, name: firewallRule.name }).from(firewallRule).where(eq(firewallRule.projectId, proj.id));
    const same = order.length === rules.length && new Set(order).size === order.length && rules.every((r) => order.includes(r.id as never));
    if (!same) throw validationFailed([{ in: "body", path: "order", message: "The order must list every rule of the project once. Read the rules, then send all their ids in the order they should run." }]);
    const names = new Map(rules.map((r) => [r.id, r.name]));
    if (ctx.dryRun) return ctx.plan({ summary: `Would put the rules of ${proj.slug} in this order: ${order.map((id) => names.get(id)).join(", ")}.`, wouldDo: [{ action: "reorder firewall rules", target: proj.slug, detail: json({ order: order.map((id) => names.get(id)) }) }], warnings: [] });
    await db.transaction(async (tx) => {
      for (const [i, id] of order.entries()) await tx.update(firewallRule).set({ position: i + 1, updatedAt: clock() }).where(eq(firewallRule.id, id));
      await audit(ctx, proj, "firewallRulesReorder", { type: "project", id: proj.id }, { order: order.map((id) => names.get(id)) })(tx);
    });
    await applied(ctx);
    return view(db, proj.id);
  });

  handle(routes.firewallBlocksCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const value = parseAddressOrRange(ctx.body.value)!; // the body schema has checked it
    const note = ctx.body.note ?? "";
    const [dup] = await db.select({ id: firewallBlock.id }).from(firewallBlock).where(and(eq(firewallBlock.projectId, proj.id), eq(firewallBlock.value, value)));
    if (dup) throw conflict("firewall_duplicate", `${value} is already on the block list.`, "Nothing to do.");
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(firewallBlock).where(eq(firewallBlock.projectId, proj.id));
    if (n >= firewallLimits.blocks) throw conflict("firewall_limit", `This project already blocks ${n} addresses and ranges, the most it can.`, "Use a wider range, or take off an entry you no longer need.", { limit: firewallLimits.blocks });
    requireGate();
    if (ctx.dryRun) return ctx.plan({ summary: `Would block ${value} for ${proj.slug}.`, wouldDo: [{ action: "block address", target: `${proj.slug}/${value}`, detail: { note } }], warnings: [] });
    const id = newId(idPrefixes.firewallBlock);
    const row = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(firewallBlock).values({ id, organisationId: proj.organisationId, projectId: proj.id, value, note, createdAt: clock() }).returning();
      await audit(ctx, proj, "firewallBlocksCreate", { type: "firewall_block", id }, { value, note })(tx);
      return saved!;
    });
    await applied(ctx);
    return toBlock(row);
  });

  handle(routes.firewallBlocksDelete, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await open(ctx);
    const ref = ctx.params.block;
    const [row] = await db.select().from(firewallBlock).where(and(eq(firewallBlock.projectId, proj.id), or(eq(firewallBlock.id, ref), eq(firewallBlock.value, parseAddressOrRange(ref) ?? ref))));
    if (!row) throw notFound();
    if (ctx.dryRun) return ctx.plan({ summary: `Would take ${row.value} off the block list of ${proj.slug}.`, wouldDo: [{ action: "unblock address", target: `${proj.slug}/${row.value}` }], warnings: [] });
    await db.transaction(async (tx) => {
      await tx.delete(firewallBlock).where(eq(firewallBlock.id, row.id));
      await audit(ctx, proj, "firewallBlocksDelete", { type: "firewall_block", id: row.id }, { value: row.value })(tx);
    });
    await applied(ctx);
    return { id: row.id as FirewallBlock["id"], deleted: true as const };
  });

  handle(routes.firewallTraffic, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await open(ctx);
    const range = ctx.query.range;
    const { step, ms, count: buckets } = STEP[range];
    const end = Math.floor(clock().getTime() / ms) * ms + ms; // the end of the bucket now falls in
    const from = end - buckets * ms;
    const rows = await db.select().from(firewallCount).where(and(eq(firewallCount.projectId, proj.id), gte(firewallCount.at, new Date(from)))).orderBy(desc(firewallCount.at));
    const series = Array.from({ length: buckets }, (_, i) => ({ at: iso(new Date(from + i * ms)), ...zero() }));
    const by = new Map<string, ReturnType<typeof zero>>();
    const totals = zero();
    for (const r of rows) {
      const key = keyOfAction[r.action];
      if (!key) continue;
      const slot = series[Math.floor((r.at.getTime() - from) / ms)];
      if (slot) slot[key] += r.count;
      const mine = by.get(r.decidedBy) ?? zero();
      by.set(r.decidedBy, mine);
      mine[key] += r.count;
      totals[key] += r.count;
    }
    const ruleRows = by.size ? await db.select({ id: firewallRule.id, name: firewallRule.name }).from(firewallRule).where(and(eq(firewallRule.projectId, proj.id), inArray(firewallRule.id, [...by.keys()]))) : [];
    const names = new Map<string, string>([...ruleRows.map((r) => [r.id, r.name] as const), [FIREWALL_BLOCK_LIST, "IP block list"], [FIREWALL_ATTACK_MODE, "Attack challenge mode"]]);
    const result: FirewallTraffic = {
      range, from: iso(new Date(from)), to: iso(new Date(end)), step, series,
      rules: [...by].map(([ruleId, c]) => ({ ruleId, name: names.get(ruleId) ?? null, ...c, total: c.deny + c.allow + c.challenge + c.rateLimit })).sort((a, b) => b.total - a.total),
      totals,
    };
    return result;
  });
};
