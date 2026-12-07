import { and, asc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { EnvironmentView } from "@onenomad/schema/entities/environment";
import { branchNameSchema, MAX_PREVIEWS_PER_APP } from "@onenomad/schema/entities/environment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { recordAudit, type AuditInput } from "../audit.ts";
import { deleteUpload } from "../build/upload.ts";
import type { Db } from "../db/client.ts";
import { deployment, environment, job, project, server } from "../db/schema.ts";
import { listContainers, removeContainer } from "../docker/containers.ts";
import { DockerError } from "../docker/errors.ts";
import { removeImage } from "../docker/images.ts";
import type { Deps } from "../http/deps.ts";
import { deleteLogs } from "../logs/store.ts";
import { reasonOf } from "../logger.ts";
import { autoAddress, bareHost } from "../proxy/address.ts";
import { listRoutes, removeRoute } from "../proxy/caddy.ts";
import { syncDomainRoutes } from "../domains/routes.ts";
import { stopInFlightWork } from "./teardown.ts";
import { environmentUrl, urlFor } from "./address.ts";
import { isUniqueViolation } from "./slug.ts";
import { refreshProtection } from "../protection/refresh.ts";
import type { AppRow } from "./lookup.ts";

// Previews (task 2.9): one environment of kind `preview` per branch of an app, made on the first deploy to the branch.
//
//   ensurePreviewEnvironment(deps, app, branch)  the branch's environment, made if it is not there
//   removePreview(deps, app, branch, audit?)     stops it, removes its route, containers, images, logs, sources and rows
//   listEnvironments(deps, app)                  production, then the previews, each with its address and live deployment
//
// A preview deploys through the same build, health check and switch as production (deploy.job.ts), reads the app's preview
// variables (the build reads the set of the environment's kind), and has its own address (`proxy/address.ts`, `hostLabel`):
// `<app>-<project>-<branch>` with the branch cleaned, and a hash of the original names when anything was cleaned or cut.
// The webhooks of task 2.10 call the first two.

export type EnvironmentRow = typeof environment.$inferSelect;

/** Why a branch name cannot name a preview, as the API's validation error. */
function badBranch(message: string) {
  return new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "preview.branch", message }] }, { message, hint: "Give the branch as git shows it, without control characters, at most 255 characters." }));
}

/** The preview environment of `branch`, made when it is not there yet. The branch is kept exactly as given. */
export async function ensurePreviewEnvironment(deps: Pick<Deps, "db" | "clock" | "log">, theApp: Pick<AppRow, "id" | "organisationId" | "projectId">, branch: string): Promise<EnvironmentRow> {
  const checked = branchNameSchema.safeParse(branch);
  if (!checked.success) throw badBranch(checked.error.issues[0]?.message ?? "That is not a branch name.");
  const find = async () => (await deps.db.select().from(environment)
    .where(and(eq(environment.appId, theApp.id), eq(environment.kind, "preview"), eq(environment.branch, branch))))[0];
  const have = await find();
  if (have) return have;
  const [{ n } = { n: 0 }] = await deps.db.select({ n: sql<number>`count(*)::int` }).from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "preview")));
  if (n >= MAX_PREVIEWS_PER_APP) {
    throw new ApiException(apiError("conflict", { reason: "too_many_previews", limit: MAX_PREVIEWS_PER_APP }, {
      message: `This app already has ${n} previews, the most it can have.`,
      hint: "Remove one you no longer need (`camp previews rm <branch>`), then deploy this branch again.",
    }));
  }
  try {
    const [row] = await deps.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: theApp.organisationId, appId: theApp.id, kind: "preview", branch, createdAt: deps.clock() }).returning();
    await refreshProtection(deps.db, theApp.projectId, deps.log); // a preview of a protected project is protected from its first request (Q-27)
    return row!;
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    return (await find())!; // a concurrent deploy to the same branch made it first
  }
}

/** Where a preview would answer, whether or not its environment exists yet (a dry run). Throws what `autoAddress` throws. */
export async function previewUrl(deps: Pick<Deps, "db" | "config">, theApp: Pick<AppRow, "id" | "slug" | "projectId" | "serverId">, branch: string): Promise<string> {
  const [row] = await deps.db.select({ projectSlug: project.slug, serverIp: server.address, domain: server.wildcardDomain })
    .from(project).innerJoin(server, eq(server.id, theApp.serverId)).where(eq(project.id, theApp.projectId));
  if (!row) throw new ApiException(apiError("not_found"));
  return urlFor(deps.config, autoAddress({ appSlug: theApp.slug, projectSlug: row.projectSlug, serverIp: bareHost(row.serverIp), domain: row.domain, previewBranch: branch }));
}

/** The app's environments, production first, then previews by when they were made. */
export async function listEnvironments(deps: Pick<Deps, "db" | "config">, theApp: Pick<AppRow, "id">): Promise<EnvironmentView[]> {
  const { db } = deps;
  const envs = await db.select().from(environment).where(eq(environment.appId, theApp.id)).orderBy(sql`${environment.kind} = 'production' desc`, asc(environment.createdAt), asc(environment.id));
  const live = new Map((await db.select({ id: deployment.id, environmentId: deployment.environmentId }).from(deployment)
    .where(and(eq(deployment.appId, theApp.id), eq(deployment.status, "live")))).map((d) => [d.environmentId, d.id]));
  const newest = new Map((await db.select({ environmentId: deployment.environmentId, at: sql<Date>`max(${deployment.createdAt})` }).from(deployment)
    .where(eq(deployment.appId, theApp.id)).groupBy(deployment.environmentId)).map((d) => [d.environmentId, d.at]));
  return Promise.all(envs.map(async (e) => {
    const liveId = live.get(e.id) ?? null;
    return {
      id: e.id as EnvironmentView["id"], organisationId: e.organisationId as EnvironmentView["organisationId"], appId: e.appId as EnvironmentView["appId"],
      kind: e.kind, branch: e.branch, createdAt: e.createdAt.toISOString(),
      url: liveId ? await environmentUrl(db, deps.config, { appId: e.appId, environmentId: e.id }) : null,
      liveDeploymentId: liveId as EnvironmentView["liveDeploymentId"],
      updatedAt: new Date(newest.get(e.id) ?? e.createdAt).toISOString(),
    };
  }));
}

export interface RemovePreviewDeps { db: Db; config: Pick<Deps["config"], "dataDir" | "caddyAdminUrl">; log?: Deps["log"] }
export interface RemovePreviewAudit { by: AuditInput["by"]; projectId: string; ip?: string | null; detail?: Record<string, unknown> }

/** Removes a preview environment found by branch. `removed` is false when the app has none for that branch (nothing was done). */
export async function removePreview(deps: RemovePreviewDeps, theApp: Pick<AppRow, "id" | "organisationId" | "slug">, branch: string, audit?: RemovePreviewAudit): Promise<{ removed: boolean; environmentId: string | null }> {
  const [env] = await deps.db.select().from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "preview"), eq(environment.branch, branch)));
  if (!env) return { removed: false, environmentId: null };
  await removePreviewEnvironment(deps, theApp, env, audit);
  return { removed: true, environmentId: env.id };
}

/**
 * What a preview has outside the database goes first, then its rows, so a failure leaves the preview listed and the removal can be
 * repeated: in-flight work stopped, its routes, its containers, its images (never one another deployment still uses), its logs, the sources
 * only it used, its job rows; then, in one transaction, the audit event and the environment (its deployments cascade).
 * Production, and every other environment of the app, is not touched.
 */
export async function removePreviewEnvironment(deps: RemovePreviewDeps, theApp: Pick<AppRow, "id" | "organisationId" | "slug">, env: EnvironmentRow, audit?: RemovePreviewAudit): Promise<void> {
  if (env.kind !== "preview") throw new Error("Only a preview environment is removed here.");
  const { db } = deps;
  const caddy = { adminUrl: deps.config.caddyAdminUrl };
  try {
    const rows = await db.select({ id: deployment.id, image: deployment.image, sourceUploadId: deployment.sourceUploadId }).from(deployment).where(eq(deployment.environmentId, env.id));
    const ids = rows.map((d) => d.id);
    if (ids.length > 0) {
      await stopInFlightWork(db, theApp.id, ids, 60_000, env.id);
      const mine = new Set(ids);
      for (const r of await listRoutes(caddy)) if (mine.has(r.deploymentId)) await removeRoute(r.hostname, caddy);
      for (const c of await listContainers({ appId: theApp.id })) if (c.owner?.deploymentId && mine.has(c.owner.deploymentId)) await removeContainer(c.id, { force: true });

      const images = [...new Set(rows.map((d) => d.image).filter((i): i is string => !!i))];
      const shared = new Set(images.length ? (await db.select({ image: deployment.image }).from(deployment).where(and(inArray(deployment.image, images), notInArray(deployment.id, ids)))).map((r) => r.image) : []);
      for (const image of images.filter((i) => !shared.has(i))) {
        await removeImage(image).catch((e) => deps.log?.warn({ image, reason: reasonOf(e) }, "A removed preview's image could not be removed; it stays on the server."));
      }

      const uploads = [...new Set(rows.map((d) => d.sourceUploadId).filter((u): u is string => !!u))];
      const usedElsewhere = new Set(uploads.length ? (await db.select({ u: deployment.sourceUploadId }).from(deployment).where(and(inArray(deployment.sourceUploadId, uploads), notInArray(deployment.id, ids)))).map((r) => r.u) : []);
      for (const u of uploads.filter((x) => !usedElsewhere.has(x))) await deleteUpload(db, deps.config.dataDir, u);
      for (const id of ids) await deleteLogs({ dataDir: deps.config.dataDir, deploymentId: id });
      await db.delete(job).where(and(inArray(job.type, ["fetch_source", "build", "deploy"]), sql`${job.payload}->>'deploymentId' in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`));
    }
  } catch (e) {
    if (!(e instanceof DockerError)) throw e;
    throw new ApiException(apiError("internal", { cause: e.code }, {
      message: `The preview's containers or images could not be removed: ${e.message}`,
      hint: "The preview is still listed, and some of what belongs to it may already be gone. Check that Docker is running, then remove it again: removing can be repeated safely.",
    }));
  }
  await db.transaction(async (tx) => {
    if (audit) {
      await recordAudit(tx, {
        by: audit.by, action: "environment.remove", target: { type: "environment", id: env.id }, organisationId: theApp.organisationId, projectId: audit.projectId,
        detail: { app: theApp.slug, branch: env.branch, kind: env.kind, ...audit.detail }, ip: audit.ip,
      });
    }
    await tx.delete(environment).where(eq(environment.id, env.id));
  });
  // The branch's domains have nothing to route to now. After the rows, so the sync sees the preview gone.
  await syncDomainRoutes(db, caddy, { appId: theApp.id });
}

