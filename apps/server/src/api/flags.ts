import { randomBytes } from "node:crypto";
import { and, count, eq, isNull, or } from "drizzle-orm";
import { flagLimits, type Flag } from "@onenomad/schema/entities/flag";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { definitionIssues, evaluateFlag, type FlagDefinition } from "@onenomad/schema/flags/evaluate";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import type { DbOrTx } from "../db/client.ts";
import { flag, flagEnvironment } from "../db/schema.ts";
import {
  ensureFlagsToken, environmentsOf, findFlagsToken, flagsTokenNote, loadDefinitions, rotateFlagsToken, toDefinition, toFlag, type FlagEnvironmentRow, type FlagRow,
} from "../flags/store.ts";
import { validationFailed, type Issue } from "../http/errors.ts";
import { isUniqueViolation } from "../projects/slug.ts";
import { bearerToken } from "../http/principal.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProject, findProjectAndApp, type ProjectRow } from "../projects/lookup.ts";

type FlagRoute = (typeof routes)["flagsList" | "flagsCreate" | "flagsGet" | "flagsUpdate" | "flagsArchive" | "flagsUnarchive" | "flagsEnvironmentUpdate"];

const notFound = () => new ApiException(apiError("not_found"));
const slugTaken = (slug: string) => new ApiException(apiError("conflict", { reason: "slug_taken", slug }, { message: `This project already has a flag called "${slug}".`, hint: "Pick another slug. An archived flag keeps its slug." }));
const archivedConflict = (slug: string) => new ApiException(apiError("conflict", { reason: "flag_archived" }, { message: `The flag "${slug}" is archived, so it cannot be changed.`, hint: "Unarchive it first." }));
const newRuleId = () => `r_${randomBytes(4).toString("hex")}`;

/** The project and the caller, authorised before anything is read or written. */
async function openProject(ctx: Ctx<FlagRoute>): Promise<{ proj: ProjectRow }> {
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
  await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
  return { proj };
}

async function findFlag(db: DbOrTx, proj: ProjectRow, ref: string): Promise<FlagRow> {
  const [row] = await db.select().from(flag).where(and(eq(flag.projectId, proj.id), or(eq(flag.id, ref), eq(flag.slug, ref))));
  if (!row) throw notFound();
  return row;
}

const viewOf = async (db: DbOrTx, row: FlagRow): Promise<Flag> => toFlag(row, await environmentsOf(db, [row.id]));

/** A definition's problems as the request's: `where` says which part of the body they are in. */
function throwIssues(defs: FlagDefinition[], where: (path: string) => string): void {
  const issues: Issue[] = defs.flatMap((d) => definitionIssues(d).map((i) => ({ in: "body" as const, path: where(i.path), message: i.message })));
  if (issues.length) throw validationFailed(issues);
}

export default (handle: Registrar) => {
  handle(routes.flagsList, async (ctx) => {
    const { db } = ctx.deps;
    const { proj } = await openProject(ctx);
    const rows = await db.select().from(flag).where(and(eq(flag.projectId, proj.id), ctx.query.archived ? undefined : isNull(flag.archivedAt))).orderBy(flag.slug);
    const envs = await environmentsOf(db, rows.map((r) => r.id));
    return { items: rows.map((r) => toFlag(r, envs)), limit: flagLimits.flagsPerProject };
  });

  handle(routes.flagsCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj } = await openProject(ctx);
    const b = ctx.body;
    const variants = b.variants ?? (b.type === "boolean" ? [{ name: "off", value: false }, { name: "on", value: true }] : null);
    if (!variants) throw validationFailed([{ in: "body", path: "variants", message: `A ${b.type} flag needs its variants: at least one, each with a name and a ${b.type === "json" ? "JSON value" : `${b.type} value`}.` }]);
    const offVariant = b.offVariant ?? variants[0]!.name;
    const fallthrough = b.fallthrough ?? variants[1]?.name ?? variants[0]!.name;
    const settings = { enabled: false, offVariant, fallthrough, rules: [], rollout: null };
    throwIssues([{ slug: b.slug, type: b.type, variants, ...settings }], (p) => p);
    const [taken] = await db.select({ id: flag.id }).from(flag).where(and(eq(flag.projectId, proj.id), eq(flag.slug, b.slug)));
    if (taken) throw slugTaken(b.slug);
    // shortcut: two requests creating flags at once can pass this check together and end a few over the limit; upgrade if that ever matters.
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(flag).where(eq(flag.projectId, proj.id));
    if (n >= flagLimits.flagsPerProject) {
      throw new ApiException(apiError("conflict", { reason: "too_many_flags", limit: flagLimits.flagsPerProject }, { message: `This project already has ${n} flags, the most it can have.`, hint: "Archive one you no longer use." }));
    }
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the ${b.type} flag "${b.slug}" in ${proj.slug}, off in production and preview.`,
        wouldDo: [{ action: "create flag", target: `${proj.slug}/${b.slug}`, detail: { type: b.type, variants: variants.map((v) => v.name), offVariant, fallthrough } }],
        warnings: [],
      });
    }
    const now = clock();
    const id = newId(idPrefixes.flag);
    const principal = ctx.principal!;
    return db.transaction(async (tx) => {
      const [row] = await tx.insert(flag).values({ id, organisationId: proj.organisationId, projectId: proj.id, slug: b.slug, description: b.description, type: b.type, variants, createdAt: now, updatedAt: now }).returning();
      await tx.insert(flagEnvironment).values(environmentKinds.map((environment) => ({ flagId: id, environment, organisationId: proj.organisationId, ...settings, updatedAt: now })));
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.flagsCreate!, target: { type: "flag", id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { project: proj.slug, slug: b.slug, type: b.type },
      });
      return viewOf(tx, row!);
    }).catch((e: unknown) => {
      // A concurrent create took the slug between the check above and the insert (flag_project_slug_uq).
      throw isUniqueViolation(e) ? slugTaken(b.slug) : e;
    });
  });

  handle(routes.flagsGet, async (ctx) => {
    const { proj } = await openProject(ctx);
    return viewOf(ctx.deps.db, await findFlag(ctx.deps.db, proj, ctx.params.flag));
  });

  handle(routes.flagsUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj } = await openProject(ctx);
    const row = await findFlag(db, proj, ctx.params.flag);
    if (row.archivedAt) throw archivedConflict(row.slug);
    const b = ctx.body;
    const envs = await environmentsOf(db, [row.id]);
    const variants = b.variants ?? row.variants;
    if (b.variants) throwIssues(envs.map((e) => ({ ...toDefinition(row, e), variants })), (p) => p.startsWith("variants") ? p : `variants (${p})`);
    const changed = (["description", "variants"] as const).filter((k) => b[k] !== undefined);
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would change the flag "${row.slug}" of ${proj.slug}${changed.length ? `: ${changed.join(", ")}` : " (nothing differs)"}.`, wouldDo: [{ action: "update flag", target: `${proj.slug}/${row.slug}`, detail: { changed } }], warnings: [] });
    }
    const principal = ctx.principal!;
    return db.transaction(async (tx) => {
      const [saved] = await tx.update(flag).set({ description: b.description ?? row.description, variants, updatedAt: clock() }).where(eq(flag.id, row.id)).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.flagsUpdate!, target: { type: "flag", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { project: proj.slug, slug: row.slug, changed } });
      return viewOf(tx, saved!);
    });
  });

  const setArchived = (archive: boolean) => async (ctx: Ctx<typeof routes.flagsArchive | typeof routes.flagsUnarchive>) => {
    const { db, clock } = ctx.deps;
    const { proj } = await openProject(ctx);
    const row = await findFlag(db, proj, ctx.params.flag);
    const word = archive ? "archive" : "unarchive";
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would ${word} the flag "${row.slug}" of ${proj.slug}.`,
        wouldDo: [{ action: `${word} flag`, target: `${proj.slug}/${row.slug}` }],
        warnings: archive ? ["Apps stop receiving the flag at once; their code falls back to its default."] : [],
      });
    }
    if (!!row.archivedAt === archive) return viewOf(db, row);
    const principal = ctx.principal!;
    return db.transaction(async (tx) => {
      const now = clock();
      const [saved] = await tx.update(flag).set({ archivedAt: archive ? now : null, updatedAt: now }).where(eq(flag.id, row.id)).returning();
      await recordAudit(tx, {
        by: principal, action: (archive ? routeAuditAction.flagsArchive : routeAuditAction.flagsUnarchive)!, target: { type: "flag", id: row.id },
        organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { project: proj.slug, slug: row.slug },
      });
      return viewOf(tx, saved!);
    });
  };
  handle(routes.flagsArchive, setArchived(true));
  handle(routes.flagsUnarchive, setArchived(false));

  handle(routes.flagsEnvironmentUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj } = await openProject(ctx);
    const row = await findFlag(db, proj, ctx.params.flag);
    if (row.archivedAt) throw archivedConflict(row.slug);
    const envName = ctx.params.environment;
    const b = ctx.body;
    // What the request changes, from the row as it is now. `lock`: held until the transaction ends, so two editors of one flag take turns and the second builds on the first's result.
    const change = async (d: DbOrTx, lock: boolean) => {
      const q = d.select().from(flagEnvironment).where(and(eq(flagEnvironment.flagId, row.id), eq(flagEnvironment.environment, envName)));
      const [current] = await (lock ? q.for("update") : q);
      if (!current) throw notFound();
      const next: Omit<FlagEnvironmentRow, "flagId" | "environment" | "organisationId" | "updatedAt"> = {
        enabled: b.enabled ?? current.enabled, offVariant: b.offVariant ?? current.offVariant, fallthrough: b.fallthrough ?? current.fallthrough,
        rules: b.rules ? b.rules.map((r) => ({ ...r, id: r.id ?? newRuleId() })) : current.rules,
        rollout: b.rollout === undefined ? current.rollout : b.rollout,
      };
      throwIssues([toDefinition(row, { ...current, ...next })], (p) => p);
      const changed = (Object.keys(next) as (keyof typeof next)[]).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(current[k]));
      return { next, changed };
    };
    if (ctx.dryRun) {
      const { next, changed } = await change(db, false);
      return ctx.plan({
        summary: `Would change the flag "${row.slug}" in ${envName}${changed.length ? `: ${changed.join(", ")}` : " (nothing differs)"}.`,
        wouldDo: [{ action: "update flag settings", target: `${proj.slug}/${row.slug} ${envName}`, detail: { changed, enabled: next.enabled } }],
        warnings: ["Apps see the change within seconds; nothing is redeployed."],
      });
    }
    const principal = ctx.principal!;
    return db.transaction(async (tx) => {
      const { next, changed } = await change(tx, true);
      const now = clock();
      await tx.update(flagEnvironment).set({ ...next, updatedAt: now }).where(and(eq(flagEnvironment.flagId, row.id), eq(flagEnvironment.environment, envName)));
      const [saved] = await tx.update(flag).set({ updatedAt: now }).where(eq(flag.id, row.id)).returning();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.flagsEnvironmentUpdate!, target: { type: "flag", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { project: proj.slug, slug: row.slug, environment: envName, changed, enabled: next.enabled },
      });
      return viewOf(tx, saved!);
    });
  });

  handle(routes.flagsEvaluate, async (ctx) => {
    const { db } = ctx.deps;
    const { project: ref, environment, context, flags: wanted } = ctx.body;
    const proj = await findProject(db, ctx.principal!.organisationId, ref);
    await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    if (ctx.dryRun) return ctx.plan({ summary: "Evaluating changes nothing; a dry run would do the same.", wouldDo: [], warnings: [] });
    const { flags } = await loadDefinitions(db, proj.id, environment);
    const slugs = wanted ?? flags.map((f) => f.slug);
    const results = slugs.map((slug) => {
      const def = flags.find((f) => f.slug === slug);
      return def ? evaluateFlag(def, context) : { slug, value: null, variant: null, reason: "error" as const, error: `The project has no flag "${slug}" (or it is archived).` };
    });
    return { environment, results };
  });

  handle(routes.flagsDefinitions, async (ctx) => {
    const { db } = ctx.deps;
    // The route is public to the shell: its credential is the app's flags token, which opens this route and nothing else.
    const presented = bearerToken(ctx.request);
    const owner = presented ? await findFlagsToken(db, presented) : null;
    if (!owner) throw new ApiException(apiError(presented ? "token_invalid" : "auth_required"));
    if (ctx.query.environment !== owner.environment) {
      throw validationFailed([{ in: "query", path: "environment", message: `This token is for ${owner.environment}, not ${ctx.query.environment}.` }]);
    }
    const defs = await loadDefinitions(db, owner.projectId, owner.environment);
    const etag = `"${defs.version}"`;
    ctx.reply.header("etag", etag).header("cache-control", "private, no-cache");
    if (ctx.request.headers["if-none-match"]?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) ctx.reply.code(304);
    return defs;
  });

  const tokenView = (environment: (typeof environmentKinds)[number], token: string, rotatedAt: Date | null) => ({ environment, token, rotatedAt: rotatedAt?.toISOString() ?? null, note: flagsTokenNote });

  handle(routes.flagsTokenGet, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    const { environment } = ctx.query;
    const t = await ensureFlagsToken(db, key, { id: app.id, organisationId: app.organisationId, projectId: proj.id }, environment, clock());
    // Showing the token is recorded; the value never is.
    await recordAudit(db, { by: principal, action: routeAuditAction.flagsTokenGet!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip, detail: { app: app.slug, project: proj.slug, environment } });
    return tokenView(environment, t.token, t.rotatedAt);
  });

  handle(routes.flagsTokenRotate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    const { environment } = ctx.query;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would make a new flags token for ${proj.slug}/${app.slug} in ${environment}.`,
        wouldDo: [{ action: "rotate flags token", target: `${proj.slug}/${app.slug} ${environment}` }],
        warnings: ["The old token stops working at once: the running app keeps its last definitions until it is deployed again."],
      });
    }
    const t = await db.transaction(async (tx) => {
      const made = await rotateFlagsToken(tx, key, { id: app.id, organisationId: app.organisationId, projectId: proj.id }, environment, clock());
      await recordAudit(tx, { by: principal, action: routeAuditAction.flagsTokenRotate!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip, detail: { app: app.slug, project: proj.slug, environment } });
      return made;
    });
    return tokenView(environment, t.token, t.rotatedAt);
  });
};
