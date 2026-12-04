import { and, count, desc, eq, inArray, like } from "drizzle-orm";
import { idPrefixes, newId, type Id } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { routeAuditAction, recordAudit } from "../audit.ts";
import { filterVisibleProjectIds, loadMemberProjectIds } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { app, bucket, deployment, environment, project, projectMember, service } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { afterCursor, pageOfRows } from "../db/paging.ts";
import { appUrls } from "../projects/address.ts";
import { findProject, toProject } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { removeAppOutsideDatabase } from "../projects/teardown.ts";
import { removeServiceOutsideDatabase } from "../services/view.ts";
import { garageFor } from "../buckets/garage.ts";
import { removeBucketOutsideDatabase, storageFailure } from "../buckets/view.ts";

const takenProjectSlugs = async (db: Db, organisationId: string, base: string): Promise<Set<string>> =>
  new Set((await db.select({ slug: project.slug }).from(project)
    .where(and(eq(project.organisationId, organisationId), like(project.slug, `${base}%`)))).map((r) => r.slug));

export default (handle: Registrar) => {
  // The shell has already authorised this one: only the owner (and a token with the deploy scope and no project list).
  handle(routes.projectsCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const principal = ctx.principal!;
    const orgId = principal.organisationId;
    const explicit = ctx.body.slug;
    const base = explicit ?? slugify(ctx.body.name, "project");
    const slug = explicit ?? freeSlug(base, await takenProjectSlugs(db, orgId, base));
    if (explicit && (await takenProjectSlugs(db, orgId, explicit)).has(explicit)) throw slugConflict("project", explicit);

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the project "${ctx.body.name}".`,
        wouldDo: [
          { action: "create project", target: slug, detail: { name: ctx.body.name, slug } },
          { action: "add project admin", target: principal.userId },
        ],
      });
    }

    const id = newId(idPrefixes.project);
    try {
      const row = await db.transaction(async (tx) => {
        const [created] = await tx.insert(project).values({ id, organisationId: orgId, name: ctx.body.name, slug, createdAt: clock() }).returning();
        await tx.insert(projectMember).values({ organisationId: orgId, projectId: id, userId: principal.userId, role: "admin" });
        await recordAudit(tx, { by: principal, action: routeAuditAction.projectsCreate, target: { type: "project", id }, organisationId: orgId, projectId: id, detail: { name: ctx.body.name, slug }, ip: ctx.ip });
        return created!;
      });
      return toProject(row);
    } catch (e) {
      if (isUniqueViolation(e)) throw slugConflict("project", slug);
      throw e;
    }
  });

  handle(routes.projectsList, async (ctx) => {
    const { db } = ctx.deps;
    const principal = ctx.principal!;
    const orgId = principal.organisationId;
    const all = (await db.select({ id: project.id }).from(project).where(eq(project.organisationId, orgId))).map((r) => r.id);
    const visible = filterVisibleProjectIds(principal, all, await loadMemberProjectIds(db, principal));
    if (!visible.length) return { items: [], nextCursor: null };
    const rows = await db.select().from(project)
      .where(and(eq(project.organisationId, orgId), inArray(project.id, visible), afterCursor(project.createdAt, project.id, ctx.query.cursor)))
      .orderBy(desc(project.createdAt), desc(project.id)).limit(ctx.query.limit + 1);
    // The apps of the whole page: three queries however many projects and apps there are (apps, their live addresses, their newest deployments).
    const page = rows.slice(0, ctx.query.limit);
    const apps = page.length ? await db.select().from(app).where(inArray(app.projectId, page.map((p) => p.id))).orderBy(app.createdAt, app.id) : [];
    const urls = await appUrls(db, ctx.deps.config, apps.map((a) => a.id));
    const newest = apps.length
      // Production only: a failed preview must not paint the app's card red.
      ? await db.selectDistinctOn([deployment.appId], { appId: deployment.appId, status: deployment.status }).from(deployment)
        .innerJoin(environment, eq(environment.id, deployment.environmentId))
        .where(and(inArray(deployment.appId, apps.map((a) => a.id)), eq(environment.kind, "production"))).orderBy(deployment.appId, desc(deployment.createdAt), desc(deployment.id))
      : [];
    const statusOf = new Map(newest.map((d) => [d.appId, d.status]));
    return pageOfRows(rows, ctx.query.limit, (r) => ({
      ...toProject(r),
      apps: apps.filter((a) => a.projectId === r.id).map((a) => ({ id: a.id as Id<typeof idPrefixes.app>, slug: a.slug, name: a.name, url: urls.get(a.id) ?? null, latestDeploymentStatus: statusOf.get(a.id) ?? null })),
    }));
  });

  handle(routes.projectsGet, async (ctx) => {
    const row = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
    await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    return toProject(row);
  });

  handle(routes.projectsUpdate, async (ctx) => {
    const { db } = ctx.deps;
    const row = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    const rename = ctx.body.name !== undefined && ctx.body.name !== row.name;

    if (ctx.dryRun) {
      return ctx.plan({
        summary: rename ? `Would rename the project "${row.name}" to "${ctx.body.name}".` : "Nothing would change.",
        wouldDo: rename ? [{ action: "rename project", target: row.slug, detail: { from: row.name, to: ctx.body.name! } }] : [],
      });
    }
    if (!rename) return toProject(row);
    return toProject(await db.transaction(async (tx) => {
      const [updated] = await tx.update(project).set({ name: ctx.body.name! }).where(eq(project.id, row.id)).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.projectsUpdate, target: { type: "project", id: row.id }, organisationId: row.organisationId, projectId: row.id, detail: { name: { from: row.name, to: ctx.body.name } }, ip: ctx.ip });
      return updated!;
    }));
  });

  handle(routes.projectsDelete, async (ctx) => {
    const { db, config } = ctx.deps;
    const row = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    const apps = await db.select().from(app).where(eq(app.projectId, row.id)).orderBy(app.createdAt, app.slug);
    const services = await db.select().from(service).where(eq(service.projectId, row.id)).orderBy(service.slug);
    const buckets = await db.select().from(bucket).where(eq(bucket.projectId, row.id)).orderBy(bucket.name);

    if (ctx.dryRun) {
      const wouldDo = [];
      for (const a of apps) {
        const [{ n }] = await db.select({ n: count() }).from(deployment).where(eq(deployment.appId, a.id)) as [{ n: number }];
        wouldDo.push({
          action: "delete app", target: `${row.slug}/${a.slug}`,
          detail: { deployments: n, removes: ["containers", "images", "proxy routes", "build cache", "uploaded sources", "deployment logs"] },
        });
      }
      for (const s of services) wouldDo.push({ action: "delete service", target: `${row.slug}/${s.slug}`, detail: { kind: s.kind, loses: "its container, its volume and all the data in it" } });
      for (const b of buckets) wouldDo.push({ action: "delete bucket", target: `${row.slug}/${b.name}`, detail: { loses: "every object in it" } });
      wouldDo.push({ action: "delete project", target: row.slug, detail: { apps: apps.length, members: "all project memberships" } });
      return ctx.plan({
        summary: `Would delete the project "${row.name}" with ${apps.length} app(s), ${services.length} data service(s) and ${buckets.length} bucket(s).`,
        wouldDo,
        warnings: ["This cannot be undone: every deployment, image, log and uploaded source of these apps is lost, and so is all the data in the project's data services and every object in its buckets.", "The audit history is kept."],
      });
    }

    // Each app is removed the same way as `appsDelete`, outside the database first, then the rows in one transaction.
    for (const a of apps) await removeAppOutsideDatabase(db, config, a.id);
    // Data services last: an app may still have been using one. Each is removed (container, network, volume) before the rows go.
    for (const s of services) await removeServiceOutsideDatabase(db, s);
    // Buckets the same way: their keys and objects go from the storage before the rows do.
    if (buckets.length) {
      const ops = await garageFor(ctx.deps).catch((e: unknown) => { throw storageFailure(e); });
      for (const b of buckets) await removeBucketOutsideDatabase(db, ops, b);
    }
    await db.transaction(async (tx) => {
      await tx.delete(project).where(eq(project.id, row.id)); // apps, environments, deployments, uploads and members cascade
      // The audit row cannot point at the project any more (and the foreign key would null it): the id is in `target`.
      await recordAudit(tx, { by: principal, action: routeAuditAction.projectsDelete, target: { type: "project", id: row.id }, organisationId: row.organisationId, projectId: null, detail: { name: row.name, slug: row.slug, apps: apps.map((a) => a.slug) }, ip: ctx.ip });
    });
    return { id: row.id as Id<typeof idPrefixes.project>, deleted: true as const };
  });
};
