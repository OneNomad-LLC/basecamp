import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { envVarChangeNote, envVarLimits, productionBranchMessage, type EnvVar, type EnvVarInput } from "@onenomad/schema/entities/env-var";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { access } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { actorOf, loadActorLabels, toActor } from "../auth/actors.ts";
import { decide, denialToError, loadMemberRole } from "../auth/authorize.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { envVar } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProjectAndApp } from "../projects/lookup.ts";

type Row = typeof envVar.$inferSelect;
type EnvRoute = typeof routes.envSet | typeof routes.envSetMany | typeof routes.envDelete | typeof routes.envList;

// Secret values are for whoever may hold `secrets:read`: the owner, a project admin, or a token with that scope on this project.
// Asked as that scope on the list route, so the scope's role floor and the token's own limits are the ones authorize.ts already has.
const secretsAccess = { operationId: "envList", access: access.scope("secrets:read") } as const;

/** The app, the caller, and what the caller may do with secrets here. Authorises before anything is read or written. */
async function open(ctx: Ctx<EnvRoute>) {
  const { db } = ctx.deps;
  const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
  const target = { organisationId: app.organisationId, projectId: proj.id };
  const principal = await ctx.authorize(target);
  const role = principal.isOwner ? null : await loadMemberRole(db, principal, proj.id);
  const secrets = decide(principal, secretsAccess, target, role);
  return { proj, app, principal, secrets, kind: ctx.params.kind };
}

async function views(ctx: Ctx<EnvRoute>, rows: Row[], reveal: boolean): Promise<EnvVar[]> {
  const labels = await loadActorLabels(ctx.deps.db, rows);
  return rows.map((r) => ({
    id: r.id as EnvVar["id"], appId: r.appId as EnvVar["appId"], kind: r.kind, key: r.key, branch: r.branch,
    value: r.secret ? (reveal ? decrypt(r.value, ctx.deps.key) : null) : r.value,
    secret: r.secret, createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), updatedBy: toActor(r, labels),
  })).sort((a, b) => (a.key !== b.key ? (a.key < b.key ? -1 : 1) : (a.branch ?? "") < (b.branch ?? "") ? -1 : 1));
}

/** A variable is addressed by its name and its branch (null: the general one). */
const slot = (key: string, branch: string | null | undefined) => `${branch ?? ""}\u0000${key}`;
const onBranch = (branch: string | null | undefined) => (branch ? eq(envVar.branch, branch) : isNull(envVar.branch));

/** Only a preview variable can name a branch. */
function refuseProductionBranch(kind: string, inputs: readonly EnvVarInput[], many: boolean): void {
  const at = inputs.findIndex((i) => i.branch);
  if (kind === "production" && at >= 0) throw validationFailed([{ in: "body", path: many ? `variables.${at}.branch` : "branch", message: productionBranchMessage }]);
}

const visibility = (secret: boolean) => (secret ? "secret" : "plain");

export default (handle: Registrar) => {
  handle(routes.envList, async (ctx) => {
    const { db } = ctx.deps;
    const { app, secrets, kind } = await open(ctx);
    const rows = await db.select().from(envVar).where(and(eq(envVar.appId, app.id), eq(envVar.kind, kind))).orderBy(asc(envVar.key));
    return { items: await views(ctx, rows, secrets.ok) };
  });

  // One implementation for "set one" and "set many": a set of one.
  async function setVariables(ctx: Ctx<typeof routes.envSet> | Ctx<typeof routes.envSetMany>, inputs: EnvVarInput[], many: boolean) {
    const { db, key, clock } = ctx.deps;
    const { proj, app, principal, secrets, kind } = await open(ctx);
    refuseProductionBranch(kind, inputs, many);
    const rows = await db.select().from(envVar).where(and(eq(envVar.appId, app.id), eq(envVar.kind, kind)));
    const before = new Map(rows.map((r) => [slot(r.key, r.branch), r]));

    // Replacing a secret needs no right to read it: the old value is never shown, the answer hides the new one, and it stays secret unless the caller says otherwise.
    // shortcut: two requests adding variables at once can pass this check together and end a few over the limit; upgrade if that ever matters.
    if (before.size + inputs.filter((i) => !before.has(slot(i.key, i.branch))).length > envVarLimits.perAppAndKind) {
      throw validationFailed([{ in: "body", path: "variables", message: `An app has at most ${envVarLimits.perAppAndKind} variables for ${kind}.` }]);
    }
    const changes = inputs.map((i) => ({ input: i, change: before.has(slot(i.key, i.branch)) ? "updated" : "created", secret: i.secret ?? before.get(slot(i.key, i.branch))?.secret ?? false }));
    const where = `${proj.slug}/${app.slug}`;
    const branchOf = (i: EnvVarInput) => (i.branch ? ` (branch ${i.branch})` : "");

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would set ${changes.length} variable(s) for ${kind} on ${where}.`,
        wouldDo: changes.map((c) => ({ action: c.change === "created" ? "create variable" : "replace variable", target: `${where} ${kind} ${c.input.key}${branchOf(c.input)}`, detail: { visibility: visibility(c.secret) } })),
        warnings: [envVarChangeNote],
      });
    }

    const now = clock();
    const saved = await db.transaction(async (tx) => {
      const out = await tx.insert(envVar).values(changes.map((c) => ({
        id: newId(idPrefixes.envVar), organisationId: app.organisationId, appId: app.id, kind, key: c.input.key, branch: c.input.branch ?? null,
        value: c.secret ? encrypt(c.input.value, key) : c.input.value, secret: c.secret, createdAt: now, updatedAt: now, ...actorOf(principal),
      }))).onConflictDoUpdate({
        target: [envVar.appId, envVar.kind, envVar.key, envVar.branch],
        set: { value: sql`excluded.value`, secret: sql`excluded.secret`, updatedAt: now, ...actorOf(principal) },
      }).returning();
      // The names and kinds only: the audit detail never holds a value.
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.envSet!,
        target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { kind, app: app.slug, project: proj.slug, changes: changes.map((c) => ({ name: c.input.key, ...(c.input.branch && { branch: c.input.branch }), change: c.change, visibility: visibility(c.secret) })) },
      });
      return out;
    });
    return { items: await views(ctx, saved, secrets.ok), appliesOnNextDeploy: true as const, note: envVarChangeNote };
  }

  handle(routes.envSet, (ctx) => setVariables(ctx, [ctx.body], false));
  handle(routes.envSetMany, (ctx) => setVariables(ctx, ctx.body.variables, true));

  handle(routes.envDelete, async (ctx) => {
    const { db } = ctx.deps;
    const { proj, app, principal, secrets, kind } = await open(ctx);
    const [row] = await db.select().from(envVar).where(and(eq(envVar.appId, app.id), eq(envVar.kind, kind), eq(envVar.key, ctx.params.key), onBranch(ctx.query.branch)));
    if (!row) throw new ApiException(apiError("not_found"));
    if (row.secret && !secrets.ok) throw new ApiException(denialToError(secrets.denial));
    const where = `${proj.slug}/${app.slug} ${kind} ${row.key}${row.branch ? ` (branch ${row.branch})` : ""}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would delete the variable ${row.key}${row.branch ? ` for branch ${row.branch}` : ""} for ${kind} on ${proj.slug}/${app.slug}.`, wouldDo: [{ action: "delete variable", target: where, detail: { visibility: visibility(row.secret) } }], warnings: [envVarChangeNote] });
    }
    await db.transaction(async (tx) => {
      await tx.delete(envVar).where(eq(envVar.id, row.id));
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.envDelete!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { kind, app: app.slug, project: proj.slug, changes: [{ name: row.key, ...(row.branch && { branch: row.branch }), change: "deleted", visibility: visibility(row.secret) }] },
      });
    });
    return { id: row.id as EnvVar["id"], key: row.key, branch: row.branch, kind, deleted: true as const, appliesOnNextDeploy: true as const, note: envVarChangeNote };
  });
};
