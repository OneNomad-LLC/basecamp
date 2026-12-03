import { eq } from "drizzle-orm";
import type { DeploymentStatus } from "@nomad-deploy/schema/entities/deployment";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { Db } from "../src/db/client.ts";
import { app, deployment, environment, project, sourceUpload } from "../src/db/schema.ts";
import { seedProject, seedServer } from "./db.ts";

// Seeds for the deployment and log endpoint tests (and the end-to-end test).

export const buildSettings = { builder: "auto" as const, rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null };

export async function seedDeployable(db: Db, organisationId: string, opts: { projectSlug?: string; appSlug?: string } = {}) {
  const server = await seedServer(db, organisationId);
  const proj = await seedProject(db, organisationId);
  await db.update(project).set({ slug: opts.projectSlug ?? "proj" }).where(eq(project.id, proj.id));
  const [theApp] = await db.insert(app).values({
    id: newId(idPrefixes.app), organisationId, projectId: proj.id, serverId: server.id, name: "Web", slug: opts.appSlug ?? "web",
    source: { type: "upload" }, buildSettings, port: 3000, healthCheckPath: "/",
  }).returning();
  const [env] = await db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId, appId: theApp!.id, kind: "production" }).returning();
  return { project: { ...proj, slug: opts.projectSlug ?? "proj" }, app: theApp!, env: env! };
}
export type Deployable = Awaited<ReturnType<typeof seedDeployable>>;

/** A row for an upload whose archive is not on disk: enough for endpoints that only reference it. */
export async function seedUploadRow(db: Db, s: { app: { id: string; organisationId: string } }) {
  const id = newId(idPrefixes.sourceUpload);
  const [row] = await db.insert(sourceUpload).values({ id, organisationId: s.app.organisationId, appId: s.app.id, storagePath: `uploads/${id}.tar.gz`, sizeBytes: 10 }).returning();
  return { ...row!, id: row!.id as `upl_${string}` };
}

const pendingSteps = () => (["build", "start_container", "health_check", "switch_traffic"] as const).map((name) => ({ name, status: "pending" as const, startedAt: null, finishedAt: null }));

/** A deployment row in any state. `createdAt` is spread by `index` so ordering is stable. */
export async function seedDeployment(
  db: Db, s: Deployable, userId: string,
  over: Partial<typeof deployment.$inferInsert> & { status: DeploymentStatus; index?: number },
) {
  const { index = 0, ...rest } = over;
  const [row] = await db.insert(deployment).values({
    id: newId(idPrefixes.deployment), organisationId: s.app.organisationId, appId: s.app.id, environmentId: s.env.id, ref: "upload",
    steps: pendingSteps(), actorType: "user", actorUserId: userId, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)), ...rest,
  }).returning();
  return row!;
}
