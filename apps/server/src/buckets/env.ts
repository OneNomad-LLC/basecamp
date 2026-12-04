import { and, eq, inArray, ne } from "drizzle-orm";
import { defaultBucketPrefix } from "@onenomad/schema/entities/bucket";
import { decrypt } from "../crypto.ts";
import type { DbOrTx } from "../db/client.ts";
import { bucket, bucketAttachment, envVar } from "../db/schema.ts";
import type { EnvEntry } from "../projects/env-vars.ts";
import { GARAGE_REGION } from "./garage-ops.ts";
import { s3EndpointFor, type UrlConfig } from "./view.ts";

/** The names an app that already uses AWS has set itself. If it has any, the `AWS_*` aliases are not added: half of them would point real AWS calls at this storage. */
const AWS_NAMES = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "AWS_SESSION_TOKEN", "AWS_PROFILE"];

/** The variables of one attachment. Pure: the endpoint is decided by the caller. */
export function bucketVariables(a: { prefix: string; alias: string; endpoint: string; accessKeyId: string; secret: string; public: boolean }, withAws: boolean): EnvEntry[] {
  const v = (key: string, value: string, secret = false): EnvEntry => ({ key, value, secret, runtimeOnly: true });
  const p = a.prefix;
  return [
    v(`${p}_ENDPOINT`, a.endpoint), v(`${p}_REGION`, GARAGE_REGION), v(`${p}_BUCKET`, a.alias),
    v(`${p}_ACCESS_KEY_ID`, a.accessKeyId, true), v(`${p}_SECRET_ACCESS_KEY`, a.secret, true), v(`${p}_FORCE_PATH_STYLE`, "true"),
    ...(a.public ? [v(`${p}_PUBLIC_URL`, `${a.endpoint}/public/${a.alias}`)] : []),
    ...(withAws && p === defaultBucketPrefix
      ? [v("AWS_ACCESS_KEY_ID", a.accessKeyId, true), v("AWS_SECRET_ACCESS_KEY", a.secret, true), v("AWS_REGION", GARAGE_REGION), v("AWS_ENDPOINT_URL_S3", a.endpoint)]
      : []),
  ];
}

/**
 * The variables the app's attached buckets give it, for its production and every preview (they share the bucket). Runtime only: builds do not get them.
 * The endpoint is the public one, so a URL the app signs works in a browser as well as in the app. The caller leaves out any the user set themselves.
 */
export async function bucketEnvFor(db: DbOrTx, encryptionKey: Buffer, appId: string, urls: UrlConfig): Promise<EnvEntry[]> {
  const rows = await db.select({ prefix: bucketAttachment.prefix, alias: bucket.alias, public: bucket.public, accessKeyId: bucketAttachment.accessKeyId, secret: bucketAttachment.secret, organisationId: bucket.organisationId })
    .from(bucketAttachment).innerJoin(bucket, eq(bucket.id, bucketAttachment.bucketId)).where(and(eq(bucketAttachment.appId, appId), ne(bucket.status, "deleting")));
  if (rows.length === 0) return [];
  const endpoint = await s3EndpointFor(db, urls, rows[0]!.organisationId);
  if (!endpoint) return []; // a server with no address a name can be made from has no storage address either
  const own = await db.select({ key: envVar.key }).from(envVar).where(and(eq(envVar.appId, appId), inArray(envVar.key, AWS_NAMES)));
  return rows.sort((a, b) => (a.prefix < b.prefix ? -1 : 1)).flatMap((r) => bucketVariables({ ...r, endpoint, secret: decrypt(r.secret, encryptionKey) }, own.length === 0));
}
