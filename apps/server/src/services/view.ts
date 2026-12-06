import { eq, inArray } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Service, ServiceAttachment, ServiceConnection } from "@onenomad/schema/entities/service";
import { loadActorLabels, toActor } from "../auth/actors.ts";
import type { DbOrTx } from "../db/client.ts";
import { app, project, service, serviceAttachment } from "../db/schema.ts";
import { DockerError } from "../docker/errors.ts";
import { removeServiceObjects } from "../docker/services.ts";
import { projectsOf } from "../storage/access.ts";
import { kinds, type Credentials } from "./kinds.ts";

/** The environments of an attachment, as the API names them. */
export const environmentsOf = (a: { inProduction: boolean; inPreview: boolean }): ("production" | "preview")[] => [...(a.inProduction ? ["production" as const] : []), ...(a.inPreview ? ["preview" as const] : [])];

export type ServiceRow = typeof service.$inferSelect;

/**
 * The services as the API shows them, with their attachments and the projects those put them in: three queries however many rows.
 * `seen` is the projects the caller may see (null: all); the attachments in other projects are left out, so a member does not learn another project's apps.
 */
export async function toServices(db: DbOrTx, rows: ServiceRow[], seen: ReadonlySet<string> | null = null): Promise<Service[]> {
  if (rows.length === 0) return [];
  const [labels, attached] = await Promise.all([
    loadActorLabels(db, rows),
    db.select({ serviceId: serviceAttachment.serviceId, appId: serviceAttachment.appId, variable: serviceAttachment.variable, inProduction: serviceAttachment.inProduction, inPreview: serviceAttachment.inPreview, sensitive: serviceAttachment.sensitive, slug: app.slug, projectId: project.id, project: project.slug, projectName: project.name })
      .from(serviceAttachment).innerJoin(app, eq(app.id, serviceAttachment.appId)).innerJoin(project, eq(project.id, app.projectId)).where(inArray(serviceAttachment.serviceId, rows.map((r) => r.id))),
  ]);
  return rows.map((r) => {
    const mine = attached.filter((a) => a.serviceId === r.id && (!seen || seen.has(a.projectId)));
    return {
      id: r.id as Service["id"], kind: r.kind, name: r.name, slug: r.slug, version: r.version,
      status: r.status, statusReason: r.statusReason, memoryMb: r.memoryMb, extensions: r.extensions, publicAccess: r.publicAccess,
      projects: projectsOf(mine),
      attachments: mine.sort((a, b) => (a.project + a.slug < b.project + b.slug ? -1 : 1)).map((a) => ({ appId: a.appId as ServiceAttachment["appId"], app: a.slug, projectId: a.projectId as ServiceAttachment["projectId"], project: a.project, variable: a.variable, environments: environmentsOf(a), sensitive: a.sensitive })),
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), updatedBy: toActor(r, labels),
    };
  });
}

/** The connection for a reader of secrets. `serverHost` is where the server is reached from outside (the public URL's host). */
export function connectionOf(row: ServiceRow, credentials: Credentials, serverHost: string): ServiceConnection | null {
  const kind = kinds[row.kind];
  if (!kind) return null;
  return {
    host: row.slug, port: kind.port, database: credentials.database ?? "", user: credentials.user ?? "", password: credentials.password ?? "",
    url: kind.connectionUrl(credentials, row.slug, kind.port, false),
    publicUrl: row.publicAccess && row.publicPort ? kind.connectionUrl(credentials, serverHost, row.publicPort, true) : null,
  };
}

/** Marks the service `deleting` and removes its container, network and volume. The caller deletes the row afterwards. Repeatable: a step that is done is skipped. */
export async function removeServiceOutsideDatabase(db: DbOrTx, row: Pick<ServiceRow, "id">): Promise<void> {
  await db.update(service).set({ status: "deleting", updatedAt: new Date() }).where(eq(service.id, row.id));
  try {
    await removeServiceObjects(row.id);
  } catch (e) {
    if (!(e instanceof DockerError)) throw e;
    throw new ApiException(apiError("internal", { cause: e.code }, {
      message: `The service's container or volume could not be removed: ${e.message}`,
      hint: "The service is still listed as deleting, and some of it may already be gone. Check that Docker is running, then delete it again: the delete can be repeated safely.",
    }));
  }
}
