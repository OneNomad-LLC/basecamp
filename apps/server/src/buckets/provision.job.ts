import { and, eq } from "drizzle-orm";
import { bucket } from "../db/schema.ts";
import { garageNames, GARAGE_S3_PORT, GARAGE_WEB_PORT } from "../docker/garage.ts";
import { DockerError } from "../docker/errors.ts";
import type { Deps } from "../http/deps.ts";
import { registerHandler } from "../jobs/queue.ts";
import { setS3Route } from "../proxy/caddy.ts";
import { garageFor } from "./garage.ts";
import { GarageError } from "./garage-ops.ts";
import { s3HostnameFor } from "./view.ts";

// One job makes a bucket in Garage from its row: the first one also starts Garage and puts the storage route into Caddy. The row says what is wanted
// (public, size limit); this makes Garage match and records `running`, or `failed` with the reason. Safe to run twice.

export const PROVISION_BUCKET_JOB_TYPE = "provision_bucket";

type JobDeps = Pick<Deps, "db" | "key" | "garage"> & { config: Pick<Deps["config"], "appsNetwork" | "garageSuffix" | "caddyAdminUrl"> };

/** Puts the storage name into Caddy (a certificate follows like an app's), pointing at Garage's S3 and web ports by name on the apps network. */
export async function ensureS3Route(deps: JobDeps, organisationId: string): Promise<void> {
  const hostname = await s3HostnameFor(deps.db, organisationId);
  if (!hostname) throw new GarageError("The server's address is not an IP address or a domain, so the storage cannot be given a name.");
  const { container } = garageNames(deps.config.garageSuffix);
  await setS3Route({ hostname, s3Upstream: `${container}:${GARAGE_S3_PORT}`, webUpstream: `${container}:${GARAGE_WEB_PORT}` }, { adminUrl: deps.config.caddyAdminUrl });
}

async function fail(db: JobDeps["db"], id: string, reason: string): Promise<void> {
  await db.update(bucket).set({ status: "failed", statusReason: reason.slice(0, 500), updatedAt: new Date() }).where(and(eq(bucket.id, id), eq(bucket.status, "creating")));
}

export async function provisionBucket(deps: JobDeps, bucketId: string): Promise<void> {
  const { db } = deps;
  const [row] = await db.select().from(bucket).where(eq(bucket.id, bucketId));
  if (!row || row.status !== "creating") return; // gone, being deleted, or already settled by another run
  try {
    const ops = await garageFor(deps);
    const garageId = row.garageId ?? await ops.createBucket(row.alias);
    await db.update(bucket).set({ garageId }).where(eq(bucket.id, row.id));
    await ops.configureBucket(garageId, { public: row.public, maxSizeMb: row.maxSizeMb });
    await ensureS3Route(deps, row.organisationId);
    await db.update(bucket).set({ status: "running", statusReason: null, updatedAt: new Date() }).where(and(eq(bucket.id, row.id), eq(bucket.status, "creating")));
  } catch (e) {
    await fail(db, row.id, e instanceof GarageError || e instanceof DockerError || e instanceof Error ? e.message : "The bucket could not be made.");
  }
}

/**
 * At server start: if there are buckets, Garage must be running and the storage route in Caddy (a restarted host, a Garage container that was removed, a
 * changed address). A server with no buckets starts nothing. Never throws: a server that cannot reach Docker still serves its API.
 */
export async function reconcileBuckets(deps: JobDeps): Promise<void> {
  const rows = await deps.db.selectDistinct({ organisationId: bucket.organisationId }).from(bucket);
  if (rows.length === 0) return;
  await garageFor(deps);
  for (const r of rows) await ensureS3Route(deps, r.organisationId);
}

export default function registerProvisionBucketJob(deps: JobDeps): void {
  registerHandler(PROVISION_BUCKET_JOB_TYPE, (job) => provisionBucket(deps, String(job.payload.bucketId)));
}
