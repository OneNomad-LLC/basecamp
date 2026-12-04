import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { DbOrTx } from "../db/client.ts";
import { envVar } from "../db/schema.ts";
import { decrypt } from "../crypto.ts";

export interface EnvEntry {
  key: string;
  /** Plaintext, decrypted. For the deploy job only: never log it, never return it from the API. */
  value: string;
  secret: boolean;
}

/**
 * What a deploy gives the app: every variable of this app and kind with its secrets decrypted, sorted by name, and a stable hash of the set
 * (an HMAC under the install key, so a hash kept on a deployment cannot be used to guess a secret). The same set always has the same hash;
 * any change to a name, a value or whether it is secret changes it.
 */
export async function envVarsFor(db: DbOrTx, encryptionKey: Buffer, appId: string, kind: EnvironmentKind): Promise<{ vars: EnvEntry[]; hash: string }> {
  const rows = await db.select().from(envVar).where(and(eq(envVar.appId, appId), eq(envVar.kind, kind)));
  const vars = rows
    .map((r): EnvEntry => ({ key: r.key, value: r.secret ? decrypt(r.value, encryptionKey) : r.value, secret: r.secret }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHmac("sha256", encryptionKey).update(JSON.stringify(vars.map((v) => [v.key, v.value, v.secret]))).digest("hex");
  return { vars, hash };
}
