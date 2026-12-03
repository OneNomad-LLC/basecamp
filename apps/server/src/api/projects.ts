import { and, count, desc, eq, inArray, like } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { routeAuditAction, recordAudit } from "../audit.ts";
import { filterVisibleProjectIds, loadMemberProjectIds } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { app, deployment, project, projectMember } from "../db/schema.ts";
import type { Registrar } from "../http/handle.ts";
import { afterCursor, findProject, pageOfRows, toProject } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { removeAppOutsideDatabase } from "../projects/teardown.ts";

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
        await recordAudit(tx, { by: principal, action: routeAuditAction.projectsCreate!, target: { type: "project", id }, organisationId: orgId, projectId: id, detail: { name: ctx.body.name, slug }, ip: ctx.ip });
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
    return pageOfRows(rows, ctx.query.limit, toProject);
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
    // Decision: a slug never changes. App addresses, CLI commands and saved links use it. Sending the
    // current slug is fine; sending another is refused, so a script cannot rename by accident.
    if (ctx.body.slug !== undefined && ctx.body.slug !== row.slug) {
      throw new ApiException(apiError("validation_failed", { field: "slug" }, {
        message: "A project's slug cannot be changed.",
        hint: `Leave \`slug\` out. Addresses and commands use "${row.slug}". To get a different slug, create a new project.`,
      }));
    }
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
      await recordAudit(tx, { by: principal, action: routeAuditAction.projectsUpdate!, target: { type: "project", id: row.id }, organisationId: row.organisationId, projectId: row.id, detail: { name: { from: row.name, to: ctx.body.name } }, ip: ctx.ip });
      return updated!;
    }));
  });

  handle(routes.projectsDelete, async (ctx) => {
    const { db, config } = ctx.deps;
    const row = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: row.organisationId, projectId: row.id });
    const apps = await db.select().from(app).where(eq(app.projectId, row.id)).orderBy(app.createdAt, app.slug);

    if (ctx.dryRun) {
      const wouldDo = [];
      for (const a of apps) {
        const [{ n }] = await db.select({ n: count() }).from(deployment).where(eq(deployment.appId, a.id)) as [{ n: number }];
        wouldDo.push({
          action: "delete app", target: `${row.slug}/${a.slug}`,
          detail: { deployments: n, removes: ["containers", "images", "proxy routes", "build cache", "uploaded sources", "deployment logs"] },
        });
      }
      wouldDo.push({ action: "delete project", target: row.slug, detail: { apps: apps.length, members: "all project memberships" } });
      return ctx.plan({
        summary: `Would delete the project "${row.name}" with ${apps.length} app(s).`,
        wouldDo,
        warnings: ["This cannot be undone: every deployment, image, log and uploaded source of these apps is lost.", "The audit history is kept."],
      });
    }

    // Each app is removed the same way as `appsDelete`, outside the database first, then the rows in one transaction.
    for (const a of apps) await removeAppOutsideDatabase(db, config, a.id);
    await db.transaction(async (tx) => {
      await tx.delete(project).where(eq(project.id, row.id)); // apps, environments, deployments, uploads and members cascade
      // The audit row cannot point at the project any more (and the foreign key would null it): the id is in `target`.
      await recordAudit(tx, { by: principal, action: routeAuditAction.projectsDelete!, target: { type: "project", id: row.id }, organisationId: row.organisationId, projectId: null, detail: { name: row.name, slug: row.slug, apps: apps.map((a) => a.slug) }, ip: ctx.ip });
    });
    return { id: row.id, deleted: true as const };
  });
};
