import { totalmem } from "node:os";
import { and, count, desc, eq, like } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId, type Id } from "@onenomad/schema/ids";
import { buildSettingsSchema, type UpdateAppInput } from "@onenomad/schema/entities/app";
import { routes } from "@onenomad/schema/routes/registry";
import { routeAuditAction, recordAudit } from "../audit.ts";
import { loadMemberRole } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { app, deployment, environment, server } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { afterCursor, findApp, findProject, pageOfRows, toApp, type AppRow } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { refreshProtection } from "../protection/refresh.ts";
import { removeAppOutsideDatabase } from "../projects/teardown.ts";
import { appsDownSince, appUrls } from "../projects/address.ts";
import { peekGarage } from "../buckets/garage.ts";
import { bucketsOfApp, releaseDeletedApp } from "../buckets/view.ts";

const NEXT_DEPLOY = "A change to the settings takes effect on the next deploy. The running version is not touched.";

const takenAppSlugs = async (db: Db, projectId: string, base: string): Promise<Set<string>> =>
  new Set((await db.select({ slug: app.slug }).from(app).where(and(eq(app.projectId, projectId), like(app.slug, `${base}%`)))).map((r) => r.slug));

/** A memory limit above what the host has can never be met: the container would not start, or a build would exhaust the host. */
function refuseAboveHostMemory(input: { memoryLimitMb?: number; buildSettings?: { buildMemoryLimitMb?: number | null } }): void {
  const hostMb = Math.floor(totalmem() / 1048576);
  const issues = ([["memoryLimitMb", input.memoryLimitMb], ["buildSettings.buildMemoryLimitMb", input.buildSettings?.buildMemoryLimitMb]] as const)
    .filter(([, mb]) => mb != null && mb > hostMb)
    .map(([path]) => ({ in: "body" as const, path, message: `This server has ${hostMb} MB of memory; a limit cannot be above it.` }));
  if (issues.length > 0) throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues }, { message: issues[0]!.message, hint: `Use at most ${hostMb} MB.` }));
}

/** The settings an update would change, as `{ field: { from, to } }`. Fields left out, or set to what they already are, are not listed. */
function changesOf(row: AppRow, input: UpdateAppInput): { set: Partial<typeof app.$inferInsert>; changes: Record<string, { from: unknown; to: unknown }> } {
  const set: Record<string, unknown> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const note = (key: string, from: unknown, to: unknown, column = key) => {
    if (JSON.stringify(from) === JSON.stringify(to)) return;
    set[column] = to;
    changes[key] = { from, to };
  };
  if (input.name !== undefined) note("name", row.name, input.name);
  if (input.port !== undefined) note("port", row.port, input.port);
  if (input.healthCheckPath !== undefined) note("healthCheckPath", row.healthCheckPath, input.healthCheckPath);
  if (input.cpuLimit !== undefined) note("cpuLimit", row.cpuLimit, input.cpuLimit);
  if (input.memoryLimitMb !== undefined) note("memoryLimitMb", row.memoryLimitMb, input.memoryLimitMb);
  if (input.skewProtectionMinutes !== undefined) note("skewProtectionMinutes", row.skewProtectionMinutes, input.skewProtectionMinutes);
  if (input.rollbackVersionsKept !== undefined) note("rollbackVersionsKept", row.rollbackVersionsKept, input.rollbackVersionsKept);
  if (input.previewsFromForks !== undefined) note("previewsFromForks", row.previewsFromForks, input.previewsFromForks);
  if (input.previewBranches !== undefined) note("previewBranches", row.previewBranches, { ...row.previewBranches, ...Object.fromEntries(Object.entries(input.previewBranches).filter(([, v]) => v !== undefined)) });
  if (input.deployOnPush !== undefined) {
    if (row.source.type !== "github") {
      throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "deployOnPush", message: "Only an app from a GitHub repository is deployed by a push." }] }, { message: "Only an app from a GitHub repository is deployed by a push.", hint: "An uploaded app deploys what `camp deploy` sends." }));
    }
    note("deployOnPush", row.deployOnPush, input.deployOnPush);
  }
  if (input.productionBranch !== undefined) {
    if (row.source.type !== "github") {
      throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "productionBranch", message: "Only an app from a GitHub repository has a production branch." }] }, { message: "Only an app from a GitHub repository has a production branch.", hint: "An uploaded app deploys what `camp deploy` sends." }));
    }
    note("productionBranch", row.source.branch, input.productionBranch, "source");
    if (changes.productionBranch) set.source = { ...row.source, branch: input.productionBranch };
  }
  if (input.buildSettings !== undefined) {
    // The contract's build settings input has no defaults: only the fields sent are here.
    const sent = Object.fromEntries(Object.entries(input.buildSettings).filter(([, v]) => v !== undefined));
    const before = buildSettingsSchema.parse(row.buildSettings); // a row saved before the build limits existed lacks them
    note("buildSettings", before, { ...before, ...sent });
  }
  return { set, changes };
}

export default (handle: Registrar) => {
  handle(routes.appsCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    const body = ctx.body;
    refuseAboveHostMemory(body);

    // One server per organisation in this version.
    const [srv] = await db.select().from(server).where(eq(server.organisationId, proj.organisationId)).limit(1);
    if (!srv) {
      throw new ApiException(apiError("conflict", { reason: "no_server" }, {
        message: "This organisation has no server to run the app on.",
        hint: "Finish the server setup first, then create the app again.",
      }));
    }
    const base = slugify(body.name, "app");
    const slug = freeSlug(base, await takenAppSlugs(db, proj.id, base));
    // The schema refuses a github source in this version, so an app made here has no branch: it is uploaded, not pulled.
    const branch: string | null = null;

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the app "${body.name}" in ${proj.slug}.`,
        wouldDo: [
          { action: "create app", target: `${proj.slug}/${slug}`, detail: { name: body.name, slug, source: body.source, port: body.port, healthCheckPath: body.healthCheckPath, cpuLimit: body.cpuLimit, memoryLimitMb: body.memoryLimitMb } },
          { action: "create environment", target: `${proj.slug}/${slug}`, detail: { kind: "production", branch } },
        ],
      });
    }

    const id = newId(idPrefixes.app);
    try {
      const row = await db.transaction(async (tx) => {
        const [created] = await tx.insert(app).values({
          id, organisationId: proj.organisationId, projectId: proj.id, serverId: srv.id, name: body.name, slug,
          source: body.source, buildSettings: body.buildSettings, port: body.port, healthCheckPath: body.healthCheckPath,
          cpuLimit: body.cpuLimit, memoryLimitMb: body.memoryLimitMb, createdAt: clock(),
        }).returning();
        await tx.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: proj.organisationId, appId: id, kind: "production", branch, createdAt: clock() });
        await recordAudit(tx, { by: principal, action: routeAuditAction.appsCreate!, target: { type: "app", id }, organisationId: proj.organisationId, projectId: proj.id, detail: { name: body.name, slug, project: proj.slug }, ip: ctx.ip });
        return created!;
      });
      await refreshProtection(db, proj.id, ctx.deps.log); // the new app's addresses are protected from their first request (Q-27)
      return toApp(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw slugConflict("app", slug);
      throw e;
    }
  });

  handle(routes.appsList, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    const rows = await db.select().from(app)
      .where(and(eq(app.projectId, proj.id), afterCursor(app.createdAt, app.id, ctx.query.cursor)))
      .orderBy(desc(app.createdAt), desc(app.id)).limit(ctx.query.limit + 1);
    const ids = rows.map((r) => r.id);
    const [urls, down] = await Promise.all([appUrls(db, ctx.deps.config, ids), appsDownSince(db, ids)]);
    return pageOfRows(rows, ctx.query.limit, (r) => toApp(r, urls.get(r.id) ?? null, down.get(r.id) ?? null));
  });

  handle(routes.appsGet, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const row = await findApp(db, proj, ctx.params.app);
    await ctx.authorize({ organisationId: row.organisationId, projectId: proj.id });
    const [urls, down] = await Promise.all([appUrls(db, ctx.deps.config, [row.id]), appsDownSince(db, [row.id])]);
    return toApp(row, urls.get(row.id) ?? null, down.get(row.id) ?? null);
  });

  handle(routes.appsUpdate, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const row = await findApp(db, proj, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: proj.id });
    refuseAboveHostMemory(ctx.body);
    const { set, changes } = changesOf(row, ctx.body);
    const changed = Object.keys(changes);
    // A fork's build can read the preview variables: only an admin (or the owner) lets forks have previews.
    if (changes.previewsFromForks?.to === true && !principal.isOwner && (await loadMemberRole(db, principal, proj.id)) !== "admin") {
      throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, { message: "Only a project admin can allow previews from forks.", hint: "A fork's code is built with the app's preview variables, which can hold secrets. Ask an admin of the project to turn it on." }));
    }
    // Which branches get previews, and which branch is production, are for the owner and project admins: they decide what is built and where it is shown.
    if ((changes.previewBranches || changes.productionBranch || changes.deployOnPush) && !principal.isOwner && (await loadMemberRole(db, principal, proj.id)) !== "admin") {
      throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, { message: "Only a project admin can change the production branch, whether a push deploys it, or which branches get previews.", hint: "Ask an admin of the project to change it." }));
    }
    // Only a new deployment picks up settings; a rename, the fork switch, the preview branches and the production branch are immediate.
    const later = changed.some((k) => !["name", "previewsFromForks", "previewBranches", "productionBranch", "deployOnPush"].includes(k));
    const answer = (r: AppRow, url: string | null, downSince: string | null) => ({
      ...toApp(r, url, downSince), appliesOnNextDeploy: later,
      note: later ? NEXT_DEPLOY : changes.productionBranch ? "The production branch is changed. Nothing is deployed now: the next push to it, or a sync, deploys it to production." : null,
    });

    if (ctx.dryRun) {
      return ctx.plan({
        summary: changed.length ? `Would change ${changed.join(", ")} on ${proj.slug}/${row.slug}.` : "Nothing would change.",
        wouldDo: changed.length ? [{ action: "update app", target: `${proj.slug}/${row.slug}`, detail: JSON.parse(JSON.stringify(changes)) }] : [],
        warnings: later ? [NEXT_DEPLOY] : [],
      });
    }
    const url = (await appUrls(db, ctx.deps.config, [row.id])).get(row.id) ?? null;
    const downSince = (await appsDownSince(db, [row.id])).get(row.id) ?? null;
    if (!changed.length) return answer(row, url, downSince);
    // The slug is never in `set`: it does not change.
    return answer(await db.transaction(async (tx) => {
      const [updated] = await tx.update(app).set(set).where(eq(app.id, row.id)).returning();
      if (changes.productionBranch) await tx.update(environment).set({ branch: changes.productionBranch.to as string }).where(and(eq(environment.appId, row.id), eq(environment.kind, "production")));
      await recordAudit(tx, { by: principal, action: routeAuditAction.appsUpdate!, target: { type: "app", id: row.id }, organisationId: row.organisationId, projectId: proj.id, detail: { changes: JSON.parse(JSON.stringify(changes)) as Record<string, unknown> }, ip: ctx.ip });
      return updated!;
    }), url, downSince);
  });

  handle(routes.appsDelete, async (ctx) => {
    const { db, config } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const row = await findApp(db, proj, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: proj.id });

    if (ctx.dryRun) {
      const [{ n }] = await db.select({ n: count() }).from(deployment).where(eq(deployment.appId, row.id)) as [{ n: number }];
      return ctx.plan({
        summary: `Would delete the app "${row.name}" and its ${n} deployment(s).`,
        wouldDo: [
          { action: "remove proxy routes and containers", target: `${proj.slug}/${row.slug}` },
          { action: "remove images, build cache, uploaded sources and deployment logs", target: `${proj.slug}/${row.slug}`, detail: { deployments: n } },
          { action: "delete app", target: `${proj.slug}/${row.slug}`, detail: { deployments: n, environments: "all" } },
        ],
        warnings: ["This cannot be undone: the address stops working and every deployment, image, log and uploaded source is lost.", "The audit history is kept."],
      });
    }

    await removeAppOutsideDatabase(db, config, row.id);
    const buckets = await bucketsOfApp(db, row.id);
    await db.transaction(async (tx) => {
      await tx.delete(app).where(eq(app.id, row.id)); // environments, deployments, uploads and bucket attachments cascade
      await recordAudit(tx, { by: principal, action: routeAuditAction.appsDelete!, target: { type: "app", id: row.id }, organisationId: row.organisationId, projectId: proj.id, detail: { name: row.name, slug: row.slug, project: proj.slug }, ip: ctx.ip });
    });
    if (buckets.length) await releaseDeletedApp(db, config, await peekGarage(ctx.deps).catch(() => undefined), buckets);
    return { id: row.id as Id<typeof idPrefixes.app>, deleted: true as const };
  });
};
