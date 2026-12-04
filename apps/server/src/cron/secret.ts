import { randomBytes } from "node:crypto";
import type { DbOrTx } from "../db/client.ts";
import { cronSecret } from "../db/schema.ts";
import { encrypt } from "../crypto.ts";

export const newCronSecret = () => `cron_${randomBytes(32).toString("base64url")}`;

/** Makes the app's cron secret if it has none: a no-op otherwise. A build calls it before it reads the variables, so the first deploy already carries the secret. */
export async function ensureCronSecret(db: DbOrTx, key: Parameters<typeof encrypt>[1], app: { id: string; organisationId: string }, now: Date): Promise<void> {
  await db.insert(cronSecret).values({ appId: app.id, organisationId: app.organisationId, secret: encrypt(newCronSecret(), key), createdAt: now }).onConflictDoNothing();
}
