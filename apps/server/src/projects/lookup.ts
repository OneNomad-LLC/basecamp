import { and, eq, lt, or, type AnyColumn, type SQL } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { buildSettingsSchema, type App } from "@nomad-deploy/schema/entities/app";
import type { Project } from "@nomad-deploy/schema/entities/project";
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

/** `url` is the app's live address (see projects/address.ts); null when nothing is live. */
export const toApp = (r: AppRow, url: string | null = null): App => ({
  id: r.id as App["id"], organisationId: r.organisationId as App["organisationId"],
  projectId: r.projectId as App["projectId"], serverId: r.serverId as App["serverId"],
  name: r.name, slug: r.slug, source: r.source, buildSettings: buildSettingsSchema.parse(r.buildSettings), port: r.port,
  healthCheckPath: r.healthCheckPath, cpuLimit: r.cpuLimit, memoryLimitMb: r.memoryLimitMb, url,
  createdAt: r.createdAt.toISOString(),
});

// Paging: newest first, the cursor is the last row's (createdAt, id). Rows must be inserted with a JS
// timestamp (millisecond precision) so the cursor round-trips exactly.
const encodeCursor = (r: { createdAt: Date; id: string }) => Buffer.from(JSON.stringify([r.createdAt.toISOString(), r.id])).toString("base64url");

/** The extra `where` condition for `cursor`, or undefined when there is none. Throws validation_failed for a bad cursor. */
export function afterCursor(createdAtCol: AnyColumn, idCol: AnyColumn, cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined;
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [string, string];
    const at = new Date(iso);
    if (typeof id === "string" && !Number.isNaN(at.getTime())) return or(lt(createdAtCol, at), and(eq(createdAtCol, at), lt(idCol, id)));
  } catch { /* fall through */ }
  throw new ApiException(apiError("validation_failed", { field: "cursor" }, { message: "The cursor is not valid.", hint: "Start again without a cursor." }));
}

/** Select `limit + 1` rows ordered by createdAt desc, id desc, then pass them here. */
export function pageOfRows<R extends { createdAt: Date; id: string }, T>(rows: R[], limit: number, map: (r: R) => T): { items: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { items: page.map(map), nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}
