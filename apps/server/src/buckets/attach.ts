import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import { encrypt } from "../crypto.ts";
import { bucketAttachment } from "../db/schema.ts";
import type { DbOrTx } from "../db/client.ts";
import type { Deps } from "../http/deps.ts";
import type { GarageOps } from "./garage-ops.ts";
import type { BucketRow } from "./view.ts";

export interface BucketAttach {
  bucket: Pick<BucketRow, "id" | "alias" | "garageId">;
  app: { id: string; slug: string; organisationId: string };
  prefix: string;
  environments?: EnvironmentKind[] | undefined;
  sensitive?: boolean | undefined;
  now: Date;
}

/**
 * Connects a running bucket to an app: an access key for the app with read and write on that bucket only, and the attachment that injects its variables.
 * `inTx` runs in the attachment's transaction (the caller's audit). No key outlives an attach that did not happen. Used by the attach route and by the
 * job that makes a bucket an import asked for.
 */
export async function attachBucket(deps: Pick<Deps, "db" | "key">, ops: GarageOps, a: BucketAttach, inTx?: (tx: DbOrTx) => Promise<void>): Promise<void> {
  const k = await ops.createKey(`nd-${a.app.slug}-${a.bucket.alias.slice(3)}`);
  try {
    await ops.allowKey(a.bucket.garageId!, k.accessKeyId);
    await deps.db.transaction(async (tx) => {
      await tx.insert(bucketAttachment).values({
        bucketId: a.bucket.id, appId: a.app.id, organisationId: a.app.organisationId, prefix: a.prefix, accessKeyId: k.accessKeyId, secret: encrypt(k.secret, deps.key),
        inProduction: !a.environments || a.environments.includes("production"), inPreview: !a.environments || a.environments.includes("preview"),
        sensitive: a.sensitive ?? true, createdAt: a.now,
      });
      await inTx?.(tx);
    });
  } catch (e) {
    await ops.deleteKey(k.accessKeyId).catch(() => undefined);
    throw e;
  }
}
