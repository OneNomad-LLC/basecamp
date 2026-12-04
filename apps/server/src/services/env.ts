import { and, eq } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { DbOrTx } from "../db/client.ts";
import { serviceNetworkName } from "../docker/services.ts";
import { service, serviceAttachment } from "../db/schema.ts";
import { decrypt } from "../crypto.ts";
import type { EnvEntry } from "../projects/env-vars.ts";
import { kinds, type Credentials } from "./kinds.ts";

export const readCredentials = (stored: string, key: Buffer): Credentials => JSON.parse(decrypt(stored, key)) as Credentials;

/**
 * The variables the app's attached services give it: each attachment's connection string (a secret unless the connection says otherwise), for the
 * environments the connection names (a preview shares the production database in version 1). `runtimeOnly`: the app's containers get them, its builds do not.
 * The caller leaves out one the user set themselves (theirs wins, as with CRON_SECRET).
 */
export async function serviceEnvFor(db: DbOrTx, encryptionKey: Buffer, appId: string, environment: EnvironmentKind): Promise<EnvEntry[]> {
  const rows = await db.select({ variable: serviceAttachment.variable, sensitive: serviceAttachment.sensitive, slug: service.slug, kind: service.kind, credentials: service.credentials })
    .from(serviceAttachment).innerJoin(service, eq(service.id, serviceAttachment.serviceId)).where(and(eq(serviceAttachment.appId, appId), eq(environment === "production" ? serviceAttachment.inProduction : serviceAttachment.inPreview, true)));
  return rows.flatMap((r) => {
    const kind = kinds[r.kind];
    return kind ? [{ key: r.variable, value: kind.connectionUrl(readCredentials(r.credentials, encryptionKey), r.slug, kind.port, false), secret: r.sensitive, runtimeOnly: true }] : [];
  });
}

/** The private networks of the app's attached services, for its container to join at start. */
export async function serviceNetworksFor(db: DbOrTx, appId: string): Promise<string[]> {
  const rows = await db.select({ id: serviceAttachment.serviceId }).from(serviceAttachment).where(eq(serviceAttachment.appId, appId));
  return rows.map((r) => serviceNetworkName(r.id));
}
