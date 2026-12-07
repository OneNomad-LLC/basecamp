import { randomBytes } from "node:crypto";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { drainDestinationInputSchema, drainLimits, drainSources, type Drain } from "@onenomad/schema/entities/drain";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import type { z } from "zod";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import { decrypt, encrypt } from "../crypto.ts";
import type { Db } from "../db/client.ts";
import { logDrain, project, projectMember } from "../db/schema.ts";
import type { Destination } from "../drains/format.ts";
import { assertOwnerOrAdmin } from "../github/access.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { warnLimited } from "../logger.ts";
import { allowsPrivateTargets } from "../notify/deliver.ts";
import { maskUrl } from "../notify/message.ts";
import { PRIVATE_TARGET_MESSAGE, resolveTarget } from "../notify/target.ts";
import type { AnyRoute } from "@onenomad/schema/routes/registry";

// Log drains (task 10.8, Q-27): the account's. The owner and the admins manage them (the route table has no project, so the check is here, as for GitHub's
// repositories). An admin who is not the owner works only with drains set for projects they administer: a drain carries those projects' logs out of the server.
// Delivery is in src/drains/; a change here asks the manager to read the rows again.

type C = Pick<Ctx<AnyRoute>, "deps" | "dryRun" | "ip" | "plan">;
const iso = (d: Date): string => d.toISOString();
const notFound = () => new ApiException(apiError("not_found"));
const conflict = (reason: ConflictReason, message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));
type Row = typeof logDrain.$inferSelect;
type Input = { name: string; destination: z.input<typeof drainDestinationInputSchema>; projects?: string[] | undefined; sources?: string[] | undefined; environments?: string[] | undefined };

/** The projects this person administers, or null for the owner (all of them). Throws for anyone who is neither. */
async function adminScope(ctx: C, p: Principal): Promise<Set<string> | null> {
  await assertOwnerOrAdmin(ctx.deps, p);
  if (p.isOwner) return null;
  const rows = await ctx.deps.db.select({ id: projectMember.projectId }).from(projectMember).where(and(eq(projectMember.organisationId, p.organisationId), eq(projectMember.userId, p.userId), eq(projectMember.role, "admin")));
  return new Set(rows.map((r) => r.id));
}

/** Whether this person may see and change the drain: the owner, or an admin of every project the drain is set for (a drain for every project is the owner's). */
const mayManage = (scope: Set<string> | null, r: Pick<Row, "projectIds">): boolean => scope === null || (r.projectIds.length > 0 && r.projectIds.every((id) => scope.has(id)));

/** Project slugs or ids to ids, within the organisation. */
async function projectIdsOf(db: Db, organisationId: string, refs: string[]): Promise<string[]> {
  if (refs.length === 0) return [];
  const rows = await db.select({ id: project.id, slug: project.slug }).from(project).where(and(eq(project.organisationId, organisationId), or(inArray(project.id, refs), inArray(project.slug, refs))));
  const ids = new Set<string>();
  for (const ref of refs) {
    const hit = rows.find((r) => r.id === ref || r.slug === ref);
    if (!hit) throw validationFailed([{ in: "body", path: "projects", message: `There is no project ${ref}.` }]);
    ids.add(hit.id);
  }
  return [...ids];
}

/** The scope a body asks for must be one this person may give: only the owner can leave the projects out (every project), an admin names projects they administer. */
function checkScope(scope: Set<string> | null, ids: string[]): void {
  if (scope === null) return;
  if (ids.length === 0) throw new ApiException(apiError("forbidden", { reason: "owner_only", needs: "owner" }, { message: "Only the owner can set a drain for every project.", hint: "Name the projects you administer." }));
  if (ids.some((id) => !scope.has(id))) throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, { message: "A drain carries a project's logs out of the server, so only an admin of the project can name it.", hint: "Name only projects you administer." }));
}

/** The host a destination sends to, to refuse a private one as notifications do. Datadog's address is fixed by its site. */
const hostOf = (d: Destination): string | null => (d.kind === "https" ? new URL(d.url).hostname : d.kind === "datadog" ? null : d.kind === "axiom" ? d.host ?? null : d.host);

async function refusePrivate(db: Db, organisationId: string, d: Destination): Promise<void> {
  const host = hostOf(d);
  if (!host) return;
  const r = await resolveTarget(`https://${host.includes(":") ? `[${host}]` : host}/`, await allowsPrivateTargets(db, organisationId));
  if (!r.ok && r.refused === "private") {
    throw validationFailed([{ in: "body", path: d.kind === "https" ? "destination.url" : "destination.host", message: PRIVATE_TARGET_MESSAGE }]);
  }
}

const readDestination = (r: Row, key: Buffer): Destination => drainDestinationInputSchema.parse(JSON.parse(decrypt(r.config, key)));

async function toDrain(ctx: C, r: Row, names: Map<string, { slug: string; name: string }>): Promise<Drain> {
  let d: Destination | null = null;
  try { d = readDestination(r, ctx.deps.key); } catch (e) { warnLimited(ctx.deps.log, `drain-settings:${r.id}`, e, "A log drain's settings could not be read, so it is shown without them; the install key may have been replaced.", { drainId: r.id }); }
  const live = ctx.deps.drains?.statusOf(r.id);
  const s = live ?? { lastSuccessAt: r.lastSuccessAt, lastAttemptAt: r.lastAttemptAt, lastError: r.lastError, sentLines: r.sentLines, droppedLines: r.droppedLines };
  return {
    id: r.id as Drain["id"], name: r.name, enabled: r.enabled, kind: r.kind,
    destination: {
      url: d?.kind === "https" ? maskUrl(d.url) : null, format: d?.kind === "https" ? d.format : null, headerNames: d?.kind === "https" ? Object.keys(d.headers ?? {}) : [],
      site: d?.kind === "datadog" ? d.site : null, dataset: d?.kind === "axiom" ? d.dataset : null,
      host: d && (d.kind === "axiom" || d.kind === "betterstack" || d.kind === "syslog") ? (d.host ?? null) : null, port: d?.kind === "syslog" ? d.port : null,
    },
    projects: r.projectIds.flatMap((id) => { const p = names.get(id); return p ? [{ id: id as Drain["projects"][number]["id"], slug: p.slug, name: p.name }] : []; }),
    sources: r.sources, environments: r.environments,
    status: { lastSuccessAt: s.lastSuccessAt ? iso(s.lastSuccessAt) : null, lastAttemptAt: s.lastAttemptAt ? iso(s.lastAttemptAt) : null, lastError: s.lastError, sentLines: s.sentLines, droppedLines: s.droppedLines },
    createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
  };
}

async function projectNames(db: Db, organisationId: string): Promise<Map<string, { slug: string; name: string }>> {
  const rows = await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(eq(project.organisationId, organisationId));
  return new Map(rows.map((p) => [p.id, { slug: p.slug, name: p.name }]));
}

async function find(db: Db, organisationId: string, scope: Set<string> | null, ref: string): Promise<Row> {
  const [row] = await db.select().from(logDrain).where(and(eq(logDrain.organisationId, organisationId), or(eq(logDrain.id, ref), eq(logDrain.name, ref))));
  if (!row || !mayManage(scope, row)) throw notFound();
  return row;
}

/** What the audit trail says about a drain: never an address, a header value or a key. */
const detailOf = (name: string, kind: string, r: { projectIds: string[]; sources: string[]; environments: string[]; enabled?: boolean }) =>
  ({ name, kind, projects: r.projectIds.length || "all", sources: r.sources, environments: r.environments, ...(r.enabled === undefined ? {} : { enabled: r.enabled }) });
const json = (o: Record<string, unknown>) => JSON.parse(JSON.stringify(o)) as Record<string, never>;

export default (handle: Registrar) => {
  const target = (r: { id: string }) => ({ type: "log_drain", id: r.id });

  handle(routes.drainsList, async (ctx) => {
    const p = ctx.principal!;
    const scope = await adminScope(ctx, p);
    const rows = (await ctx.deps.db.select().from(logDrain).where(eq(logDrain.organisationId, p.organisationId)).orderBy(logDrain.createdAt, logDrain.id)).filter((r) => mayManage(scope, r));
    const names = await projectNames(ctx.deps.db, p.organisationId);
    return { items: await Promise.all(rows.map((r) => toDrain(ctx, r, names))) };
  });

  handle(routes.drainsCreate, async (ctx) => {
    const { db, key } = ctx.deps;
    const p = ctx.principal!;
    const scope = await adminScope(ctx, p);
    const b = ctx.body as Input;
    const dest = drainDestinationInputSchema.parse(b.destination);
    const projectIds = await projectIdsOf(db, p.organisationId, b.projects ?? []);
    checkScope(scope, projectIds);
    const sources = b.sources ?? [...drainSources];
    const environments = b.environments ?? [...environmentKinds];
    if ((await db.select({ n: sql<number>`count(*)::int` }).from(logDrain).where(eq(logDrain.organisationId, p.organisationId)))[0]!.n >= drainLimits.maxDrains) {
      throw conflict("drain_limit", `There are already ${drainLimits.maxDrains} log drains.`, "Delete one you do not use.");
    }
    if ((await db.select({ id: logDrain.id }).from(logDrain).where(and(eq(logDrain.organisationId, p.organisationId), eq(logDrain.name, b.name)))).length > 0) {
      throw conflict("drain_name_taken", `A drain named ${b.name} already exists.`, "Pick another name, or change the existing drain.");
    }
    await refusePrivate(db, p.organisationId, dest);
    const detail = detailOf(b.name, dest.kind, { projectIds, sources, environments });
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would add the ${dest.kind} drain ${b.name} for ${projectIds.length || "every"} project${projectIds.length === 1 ? "" : "s"}: ${sources.join(", ")} in ${environments.join(" and ")}.`, wouldDo: [{ action: "add log drain", target: b.name, detail: json(detail) }], warnings: dest.kind === "https" ? ["Its signing secret would be shown once, in the answer."] : [] });
    }
    const secret = dest.kind === "https" ? `ds_${randomBytes(32).toString("hex")}` : null;
    const row = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(logDrain).values({
        id: newId(idPrefixes.logDrain), organisationId: p.organisationId, name: b.name, kind: dest.kind, config: encrypt(JSON.stringify(dest), key), signingSecret: secret ? encrypt(secret, key) : null,
        projectIds, sources, environments,
      }).returning();
      await recordAudit(tx, { by: p, action: routeAuditAction.drainsCreate!, target: target(saved!), organisationId: p.organisationId, ip: ctx.ip, detail });
      return saved!;
    });
    await ctx.deps.drains?.reload();
    return { ...(await toDrain(ctx, row, await projectNames(db, p.organisationId))), signingSecret: secret };
  });

  handle(routes.drainsUpdate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const scope = await adminScope(ctx, p);
    const row = await find(db, p.organisationId, scope, ctx.params.drain);
    const b = ctx.body as Partial<Input> & { enabled?: boolean };
    if (b.name !== undefined && b.name !== row.name && (await db.select({ id: logDrain.id }).from(logDrain).where(and(eq(logDrain.organisationId, p.organisationId), eq(logDrain.name, b.name)))).length > 0) {
      throw conflict("drain_name_taken", `A drain named ${b.name} already exists.`, "Pick another name.");
    }
    const projectIds = b.projects === undefined ? row.projectIds : await projectIdsOf(db, p.organisationId, b.projects);
    if (b.projects !== undefined) checkScope(scope, projectIds);
    const dest = b.destination === undefined ? null : drainDestinationInputSchema.parse(b.destination);
    // An HTTPS drain has a signing secret that is shown once, when it is made; a drain that was another kind has none to show, so it cannot become one.
    if (dest?.kind === "https" && row.kind !== "https") throw validationFailed([{ in: "body", path: "destination", message: "A drain cannot change into an HTTPS drain, because its signing secret could not be shown. Add a new drain." }]);
    if (dest) await refusePrivate(db, p.organisationId, dest);
    const next = { name: b.name ?? row.name, projectIds, sources: b.sources ?? row.sources, environments: b.environments ?? row.environments, enabled: b.enabled ?? row.enabled };
    const kind = dest?.kind ?? row.kind;
    const detail = { ...detailOf(next.name, kind, next), destinationChanged: dest !== null };
    if (ctx.dryRun) return ctx.plan({ summary: `Would change the drain ${row.name}.`, wouldDo: [{ action: "change log drain", target: row.name, detail: json(detail) }], warnings: [] });
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.update(logDrain).set({
        ...next, kind, updatedAt: clock(),
        ...(dest ? { config: encrypt(JSON.stringify(dest), key), ...(dest.kind === "https" ? {} : { signingSecret: null }) } : {}),
      }).where(eq(logDrain.id, row.id)).returning();
      await recordAudit(tx, { by: p, action: routeAuditAction.drainsUpdate!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail });
      return r!;
    });
    await ctx.deps.drains?.reload();
    return toDrain(ctx, saved, await projectNames(db, p.organisationId));
  });

  handle(routes.drainsDelete, async (ctx) => {
    const { db } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const row = await find(db, p.organisationId, await adminScope(ctx, p), ctx.params.drain);
    if (ctx.dryRun) return ctx.plan({ summary: `Would delete the drain ${row.name}; lines waiting in its buffer would be lost.`, wouldDo: [{ action: "delete log drain", target: row.name }], warnings: [] });
    await db.transaction(async (tx) => {
      await tx.delete(logDrain).where(eq(logDrain.id, row.id));
      await recordAudit(tx, { by: p, action: routeAuditAction.drainsDelete!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail: detailOf(row.name, row.kind, row) });
    });
    await ctx.deps.drains?.reload();
    return { id: row.id as Drain["id"], deleted: true as const };
  });

  handle(routes.drainsTest, async (ctx) => {
    const { db } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const row = await find(db, p.organisationId, await adminScope(ctx, p), ctx.params.drain);
    if (ctx.dryRun) return ctx.plan({ summary: `Would send one sample line to the drain ${row.name}.`, wouldDo: [{ action: "send test line", target: row.name }], warnings: [] });
    const result = ctx.deps.drains ? await ctx.deps.drains.test(row.id) : { ok: false, error: "Log drains are not running on this server.", note: null };
    await recordAudit(db, { by: p, action: routeAuditAction.drainsTest!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail: { name: row.name, ok: result.ok } });
    return result;
  });
};
