import { and, asc, eq, inArray, or } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { envVarChangeNote } from "@onenomad/schema/entities/env-var";
import { sharedEnvVarLimits, type SharedEnvVar, type SharedEnvVarInput } from "@onenomad/schema/entities/shared-env-var";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { loadActorLabels, toActor } from "../auth/actors.ts";
import { filterVisibleProjectIds, loadMemberProjectIds, type Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import { project, sharedEnvVar, sharedEnvVarProject } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";

// Account-level variables (task 8.2, Q-23). The owner sets, links and deletes them; anyone else lists the ones linked to projects they may see.
// A shared secret's value is never returned, to anyone: it is replaced, not read back. How an app gets them at deploy: projects/env-vars.ts.

type Row = typeof sharedEnvVar.$inferSelect;
type SharedRoute = typeof routes.envSharedList | typeof routes.envSharedSet | typeof routes.envSharedSetMany | typeof routes.envSharedDelete;

const actorOf = (p: Principal) => ({ actorType: p.kind === "token" ? "token" as const : "user" as const, actorUserId: p.userId, actorTokenId: p.kind === "token" ? p.tokenId : null });
const visibility = (secret: boolean) => (secret ? "secret" : "plain");

/** The list's shape. `seeAll`: the owner, who also sees a variable linked to nothing. Everyone else sees a variable only through a project they may see. */
async function views(ctx: Ctx<SharedRoute>, principal: Principal, rows: Row[], seeAll: boolean): Promise<SharedEnvVar[]> {
  const { db } = ctx.deps;
  const all = await db.select({ id: project.id, slug: project.slug, name: project.name }).from(project).where(eq(project.organisationId, principal.organisationId));
  const visible = new Set(filterVisibleProjectIds(principal, all.map((p) => p.id), seeAll ? all.map((p) => p.id) : await loadMemberProjectIds(db, principal)));
  const links = rows.length ? await db.select().from(sharedEnvVarProject).where(inArray(sharedEnvVarProject.variableId, rows.map((r) => r.id))) : [];
  const byId = new Map(all.map((p) => [p.id, p]));
  const labels = await loadActorLabels(db, rows);
  return rows.flatMap((r) => {
    const projects = links.filter((l) => l.variableId === r.id && visible.has(l.projectId)).map((l) => byId.get(l.projectId)!).sort((a, b) => (a.slug < b.slug ? -1 : 1));
    if (!seeAll && projects.length === 0) return [];
    return [{
      id: r.id as SharedEnvVar["id"], key: r.key, value: r.secret ? null : r.value, secret: r.secret, environments: r.environments,
      projects: projects as SharedEnvVar["projects"], createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), updatedBy: toActor(r, labels),
    }];
  }).sort((a, b) => (a.key < b.key ? -1 : 1));
}

const seesAll = (p: Principal) => p.isOwner && (p.kind === "session" || p.projectIds === null);

export default (handle: Registrar) => {
  handle(routes.envSharedList, async (ctx) => {
    const principal = ctx.principal!;
    const rows = await ctx.deps.db.select().from(sharedEnvVar).where(eq(sharedEnvVar.organisationId, principal.organisationId)).orderBy(asc(sharedEnvVar.key));
    return { items: await views(ctx, principal, rows, seesAll(principal)) };
  });

  // One implementation for "set one" and "set many": a set of one.
  async function setVariables(ctx: Ctx<typeof routes.envSharedSet> | Ctx<typeof routes.envSharedSetMany>, inputs: SharedEnvVarInput[]) {
    const { db, key, clock } = ctx.deps;
    const principal = ctx.principal!;
    const organisationId = principal.organisationId;

    const refs = [...new Set(inputs.flatMap((i) => i.projects))];
    const found = refs.length ? await db.select({ id: project.id, slug: project.slug }).from(project)
      .where(and(eq(project.organisationId, organisationId), or(inArray(project.id, refs), inArray(project.slug, refs)))) : [];
    const resolve = (ref: string) => found.find((p) => p.id === ref || p.slug === ref)?.id;
    const missing = refs.filter((r) => !resolve(r));
    if (missing.length) throw validationFailed([{ in: "body", path: "projects", message: `No such project: ${missing.join(", ")}.` }]);

    const before = new Map((await db.select().from(sharedEnvVar).where(eq(sharedEnvVar.organisationId, organisationId))).map((r) => [r.key, r]));
    const noValue = inputs.filter((i) => i.value === undefined && !before.has(i.key)).map((i) => i.key);
    if (noValue.length) throw validationFailed([{ in: "body", path: "value", message: `A new variable needs a value: ${noValue.join(", ")}.` }]);
    // shortcut: two requests adding variables at once can pass this check together and end a few over the limit; upgrade if that ever matters.
    if (before.size + inputs.filter((i) => !before.has(i.key)).length > sharedEnvVarLimits.perAccount) {
      throw validationFailed([{ in: "body", path: "variables", message: `The account has at most ${sharedEnvVarLimits.perAccount} shared variables.` }]);
    }
    const changes = inputs.map((i) => ({ input: i, change: before.has(i.key) ? "updated" : "created", secret: i.secret ?? before.get(i.key)?.secret ?? false }));

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would set ${changes.length} shared variable(s).`,
        wouldDo: changes.map((c) => ({ action: c.change === "created" ? "create shared variable" : "replace shared variable", target: c.input.key, detail: { visibility: visibility(c.secret), environments: c.input.environments, projects: c.input.projects } })),
        warnings: [envVarChangeNote],
      });
    }

    const now = clock();
    const saved = await db.transaction(async (tx) => {
      const out: Row[] = [];
      for (const c of changes) {
        const old = before.get(c.input.key);
        // Changing only the secret flag of an existing variable would need the value again: the stored one may not be re-labelled blind.
        if (old && c.input.value === undefined && c.secret !== old.secret) {
          throw validationFailed([{ in: "body", path: "secret", message: `Send a value of ${c.input.key} to change whether it is secret.` }]);
        }
        const value = c.input.value === undefined ? old!.value : c.secret ? encrypt(c.input.value, key) : c.input.value;
        const [row] = await tx.insert(sharedEnvVar).values({
          id: old?.id ?? newId(idPrefixes.sharedEnvVar), organisationId, key: c.input.key, value, secret: c.secret, environments: c.input.environments,
          createdAt: now, updatedAt: now, ...actorOf(principal),
        }).onConflictDoUpdate({
          target: [sharedEnvVar.organisationId, sharedEnvVar.key],
          set: { value, secret: c.secret, environments: c.input.environments, updatedAt: now, ...actorOf(principal) },
        }).returning();
        out.push(row!);
        await tx.delete(sharedEnvVarProject).where(eq(sharedEnvVarProject.variableId, row!.id));
        const ids = [...new Set(c.input.projects.map((r) => resolve(r)!))];
        if (ids.length) await tx.insert(sharedEnvVarProject).values(ids.map((projectId) => ({ variableId: row!.id, projectId })));
      }
      // The names, environments and project slugs only: the audit detail never holds a value.
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.envSharedSet!, target: { type: "shared_env_var", id: out[0]!.id }, organisationId, ip: ctx.ip,
        detail: { changes: changes.map((c) => ({ name: c.input.key, change: c.change, visibility: visibility(c.secret), environments: c.input.environments, projects: c.input.projects })) },
      });
      return out;
    });
    return { items: await views(ctx, principal, saved, true), appliesOnNextDeploy: true as const, note: envVarChangeNote };
  }

  handle(routes.envSharedSet, (ctx) => setVariables(ctx, [ctx.body]));
  handle(routes.envSharedSetMany, (ctx) => setVariables(ctx, ctx.body.variables));

  handle(routes.envSharedDelete, async (ctx) => {
    const { db } = ctx.deps;
    const principal = await ctx.authorize({ organisationId: ctx.principal!.organisationId, projectId: null });
    const [row] = await db.select().from(sharedEnvVar).where(and(eq(sharedEnvVar.organisationId, principal.organisationId), eq(sharedEnvVar.key, ctx.params.key)));
    if (!row) throw new ApiException(apiError("not_found"));
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would delete the shared variable ${row.key}.`, wouldDo: [{ action: "delete shared variable", target: row.key, detail: { visibility: visibility(row.secret) } }], warnings: [envVarChangeNote] });
    }
    await db.transaction(async (tx) => {
      await tx.delete(sharedEnvVar).where(eq(sharedEnvVar.id, row.id));
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.envSharedDelete!, target: { type: "shared_env_var", id: row.id }, organisationId: row.organisationId, ip: ctx.ip,
        detail: { changes: [{ name: row.key, change: "deleted", visibility: visibility(row.secret) }] },
      });
    });
    return { id: row.id as SharedEnvVar["id"], key: row.key, deleted: true as const, appliesOnNextDeploy: true as const, note: envVarChangeNote };
  });
};
