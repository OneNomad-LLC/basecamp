import { and, eq, or } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { buildSettingsSchema, type App } from "@onenomad/schema/entities/app";
import type { Project } from "@onenomad/schema/entities/project";
import type { DbOrTx } from "../db/client.ts";
import { app, project } from "../db/schema.ts";

// Shared by the project, app, upload, deployment, log and rollback endpoints. This is not under src/api/
// because every .ts file there is loaded as an api file.

export type ProjectRow = typeof project.$inferSelect;
export type AppRow = typeof app.$inferSelect;

const notFound = () => new ApiException(apiError("not_found"));

/**
 * The project with this id or slug in the organisation. A miss, and another organisation's project, are both
 * `not_found`. Call `ctx.authorize({ organisationId: row.organisationId, projectId: row.id })` with the result.
 */
export async function findProject(db: DbOrTx, organisationId: string, ref: string): Promise<ProjectRow> {
  const [row] = await db.select().from(project)
    .where(and(eq(project.organisationId, organisationId), or(eq(project.id, ref), eq(project.slug, ref))));
  if (!row) throw notFound();
  return row;
}

/** The app with this slug or id inside an already-found project. */
export async function findApp(db: DbOrTx, proj: ProjectRow, ref: string): Promise<AppRow> {
  const [row] = await db.select().from(app)
    .where(and(eq(app.projectId, proj.id), or(eq(app.id, ref), eq(app.slug, ref))));
  if (!row) throw notFound();
  return row;
}

/** `findProject` then `findApp`, for routes that name both. */
export async function findProjectAndApp(db: DbOrTx, organisationId: string, projectRef: string, appRef: string): Promise<{ project: ProjectRow; app: AppRow }> {
  const proj = await findProject(db, organisationId, projectRef);
  return { project: proj, app: await findApp(db, proj, appRef) };
}

export const toProject = (r: ProjectRow): Project => ({
  id: r.id as Project["id"], organisationId: r.organisationId as Project["organisationId"],
  name: r.name, slug: r.slug, createdAt: r.createdAt.toISOString(),
});

/** `url` is the app's live address and `downSince` since when it has not answered (see projects/address.ts); both null when nothing is live. */
export const toApp = (r: AppRow, url: string | null = null, downSince: string | null = null): App => ({
  id: r.id as App["id"], organisationId: r.organisationId as App["organisationId"],
  projectId: r.projectId as App["projectId"], serverId: r.serverId as App["serverId"],
  name: r.name, slug: r.slug, source: r.source, buildSettings: buildSettingsSchema.parse(r.buildSettings), port: r.port,
  healthCheckPath: r.healthCheckPath, cpuLimit: r.cpuLimit, memoryLimitMb: r.memoryLimitMb, deployOnPush: r.deployOnPush, previewBranches: r.previewBranches, previewsFromForks: r.previewsFromForks, skewProtectionMinutes: r.skewProtectionMinutes, url, downSince, rollbackVersionsKept: r.rollbackVersionsKept,
  createdAt: r.createdAt.toISOString(),
});

// The paging helpers moved to db/paging.ts. api/apps.ts (task 1.48's file) still imports them from here: point it at
// db/paging.ts and delete this line once 1.48 has merged.
export { afterCursor, pageOfRows } from "../db/paging.ts";

