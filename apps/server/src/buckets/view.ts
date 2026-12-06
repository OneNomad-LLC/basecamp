import { and, eq, inArray } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Bucket, BucketAttachment } from "@onenomad/schema/entities/bucket";
import { idPrefixes } from "@onenomad/schema/ids";
import { loadActorLabels, toActor } from "../auth/actors.ts";
import type { DbOrTx } from "../db/client.ts";
import { app, bucket, bucketAttachment, domain, environment, project, server } from "../db/schema.ts";
import { environmentsOf } from "../services/view.ts";
import { projectsOf } from "../storage/access.ts";
import type { Deps } from "../http/deps.ts";
import { urlFor } from "../projects/address.ts";
import { ServerAddressError, hostnameColumns, hostnameOf, s3Hostname } from "../proxy/address.ts";
import { GarageError, type GarageOps } from "./garage-ops.ts";

export type BucketRow = typeof bucket.$inferSelect;
/** The bucket's name in Garage, made from its id: never the name the person chose, which may be reused. */
export const aliasOf = (id: string) => `nd-${id.slice(idPrefixes.bucket.length + 1, idPrefixes.bucket.length + 17)}`;

export type UrlConfig = Pick<Deps["config"], "appsDomain" | "ipTls"> & Partial<Pick<Deps["config"], "publicBaseUrl">>;

/** The buckets as the API shows them, with their attachments and the projects those put them in. `seen` is as for `toServices`. */
export async function toBuckets(db: DbOrTx, rows: BucketRow[], seen: ReadonlySet<string> | null = null): Promise<Bucket[]> {
  if (rows.length === 0) return [];
  const [labels, attached] = await Promise.all([
    loadActorLabels(db, rows),
    db.select({ bucketId: bucketAttachment.bucketId, appId: bucketAttachment.appId, prefix: bucketAttachment.prefix, accessKeyId: bucketAttachment.accessKeyId, inProduction: bucketAttachment.inProduction, inPreview: bucketAttachment.inPreview, sensitive: bucketAttachment.sensitive, slug: app.slug, projectId: project.id, project: project.slug, projectName: project.name })
      .from(bucketAttachment).innerJoin(app, eq(app.id, bucketAttachment.appId)).innerJoin(project, eq(project.id, app.projectId)).where(inArray(bucketAttachment.bucketId, rows.map((r) => r.id))),
  ]);
  return rows.map((r) => {
    const mine = attached.filter((a) => a.bucketId === r.id && (!seen || seen.has(a.projectId)));
    return {
      id: r.id as Bucket["id"], name: r.name, public: r.public, maxSizeMb: r.maxSizeMb,
      status: r.status, statusReason: r.statusReason,
      projects: projectsOf(mine),
      attachments: mine.sort((a, b) => (a.project + a.slug < b.project + b.slug ? -1 : 1))
        .map((a) => ({ appId: a.appId as BucketAttachment["appId"], app: a.slug, projectId: a.projectId as BucketAttachment["projectId"], project: a.project, prefix: a.prefix, accessKeyId: a.accessKeyId, environments: environmentsOf(a), sensitive: a.sensitive })),
      createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), updatedBy: toActor(r, labels),
    };
  });
}

/** The name the storage answers on for this organisation's server, or null when the server has no address a name can be made from. */
export async function s3HostnameFor(db: DbOrTx, organisationId: string): Promise<string | null> {
  const [s] = await db.select({ address: server.address, domain: server.wildcardDomain }).from(server).where(eq(server.organisationId, organisationId)).limit(1);
  if (!s) return null;
  try {
    return s3Hostname({ serverIp: s.address, domain: s.domain });
  } catch (e) {
    if (e instanceof ServerAddressError) return null;
    throw e;
  }
}

/** The S3 endpoint an app is given and a browser uses: https on a server with a domain, and in IP mode https once Caddy holds the name's certificate, else http. */
export async function s3EndpointFor(db: DbOrTx, urls: UrlConfig, organisationId: string): Promise<string | null> {
  const host = await s3HostnameFor(db, organisationId);
  return host ? urlFor(urls, host) : null;
}

/**
 * The origins a bucket's CORS rule allows: the production and preview addresses of every app attached to it, and their verified custom domains.
 * In IP mode a name answers on both http and https while its certificate is pending, so both are allowed; with a domain, https only.
 */
export async function corsOrigins(db: DbOrTx, urls: UrlConfig, bucketId: string): Promise<string[]> {
  // The dashboard's own address is always allowed: its file browser uploads with a signed address from the browser.
  const dashboard = urls.publicBaseUrl ? [new URL(urls.publicBaseUrl).origin] : [];
  const apps = (await db.select({ appId: bucketAttachment.appId }).from(bucketAttachment).where(eq(bucketAttachment.bucketId, bucketId))).map((a) => a.appId);
  if (apps.length === 0) return dashboard;
  const hosts = new Set<string>();
  const envs = await db.select({ appId: app.id, ...hostnameColumns }).from(app)
    .innerJoin(project, eq(project.id, app.projectId)).innerJoin(server, eq(server.id, app.serverId)).innerJoin(environment, eq(environment.appId, app.id))
    .where(inArray(app.id, apps));
  for (const e of envs) {
    try { hosts.add(hostnameOf(e)); } catch (err) { if (!(err instanceof ServerAddressError)) throw err; }
  }
  for (const d of await db.select({ hostname: domain.hostname }).from(domain).where(and(inArray(domain.appId, apps), eq(domain.status, "verified")))) hosts.add(d.hostname);
  return [...dashboard, ...[...hosts].sort().flatMap((h) => (urls.appsDomain ? [`https://${h}`] : [`https://${h}`, `http://${h}`]))];
}

/** Makes the bucket's CORS rule match the apps attached to it now. Called after every attach and detach. */
export async function syncCors(db: DbOrTx, urls: UrlConfig, ops: GarageOps, row: Pick<BucketRow, "id" | "garageId" | "alias">): Promise<void> {
  if (!row.garageId) return;
  await ops.setCors(row.garageId, row.alias, await corsOrigins(db, urls, row.id));
}

/** A Garage failure as the API's error: the storage server is the one thing outside the database, so say so and say what to do. */
export function storageFailure(e: unknown): ApiException | unknown {
  if (!(e instanceof GarageError)) return e;
  return new ApiException(apiError("internal", { cause: "storage" }, { message: e.message, hint: "Check that Docker is running and the storage container (nd-garage) is healthy, then try again: nothing was changed." }));
}

/**
 * Removes the bucket's keys and the bucket itself (with every object) from Garage, then marks nothing: the caller deletes the row afterwards.
 * Repeatable: what is already gone is skipped.
 */
export async function removeBucketOutsideDatabase(db: DbOrTx, ops: GarageOps | undefined, row: Pick<BucketRow, "id" | "garageId" | "alias">): Promise<void> {
  await db.update(bucket).set({ status: "deleting", updatedAt: new Date() }).where(eq(bucket.id, row.id));
  if (!ops) return; // it never reached Garage: nothing to remove there
  try {
    for (const a of await db.select({ accessKeyId: bucketAttachment.accessKeyId }).from(bucketAttachment).where(eq(bucketAttachment.bucketId, row.id))) await ops.deleteKey(a.accessKeyId);
    if (row.garageId) await ops.deleteBucket(row.garageId, row.alias);
  } catch (e) {
    throw storageFailure(e);
  }
}

/** The keys and buckets an app is attached to, read before the app is deleted (its attachment rows go with it). */
export const bucketsOfApp = (db: DbOrTx, appId: string) =>
  db.select({ id: bucket.id, garageId: bucket.garageId, alias: bucket.alias, accessKeyId: bucketAttachment.accessKeyId })
    .from(bucketAttachment).innerJoin(bucket, eq(bucket.id, bucketAttachment.bucketId)).where(eq(bucketAttachment.appId, appId));

/**
 * After an app is deleted: its access keys stop working and its addresses leave the buckets' CORS rules. Best effort and silent: the app is already gone,
 * and a storage that is not running holds no one's session (the next attach or detach of any app repeats the CORS update).
 */
export async function releaseDeletedApp(db: DbOrTx, urls: UrlConfig, ops: GarageOps | undefined, rows: Awaited<ReturnType<typeof bucketsOfApp>>): Promise<void> {
  if (!ops) return;
  for (const r of rows) {
    await ops.deleteKey(r.accessKeyId).catch(() => undefined);
    await syncCors(db, urls, ops, r).catch(() => undefined);
  }
}
