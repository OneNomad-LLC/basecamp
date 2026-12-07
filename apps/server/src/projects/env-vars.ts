import { createHmac } from "node:crypto";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { DbOrTx } from "../db/client.ts";
import { CRON_SECRET_ENV } from "@onenomad/schema/entities/cron";
import { app, cronSecret, envVar, sharedEnvVar, sharedEnvVarProject } from "../db/schema.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { bucketEnvFor } from "../buckets/env.ts";
import type { UrlConfig } from "../buckets/view.ts";
import { serviceEnvFor } from "../services/env.ts";
import { FLAGS_TOKEN_ENV, FLAGS_URL_ENV } from "@onenomad/schema/entities/flag";
import { ensureFlagsToken } from "../flags/store.ts";

/**
 * What a deploy needs to know about the server's addresses: the object storage's mode, and where an app's containers reach this server (task 8.6; none: no flag variables).
 * `flagsToken` is the app's flags token for the environment, made by `snapshotEnv` before the read so that `envVarsFor` writes nothing.
 */
export type EnvUrls = UrlConfig & { flagsBaseUrl?: string; flagsToken?: string };

export interface EnvEntry {
  key: string;
  /** Plaintext, decrypted. For the deploy job only: never log it, never return it from the API. */
  value: string;
  secret: boolean;
  /** Set on what an attached data service gives the app: the app's containers get it, its builds do not. */
  runtimeOnly?: true;
  /** Set on what came from an account-level shared variable (task 8.2): the deployment's snapshot keeps it, so it records which variables applied. */
  shared?: true;
}

/** One row per name: a row with a branch replaces the general row of the same name. */
function mergeBranchRows<R extends { key: string; branch: string | null }>(rows: readonly R[]): R[] {
  const byKey = new Map<string, R>();
  for (const r of rows) if (!byKey.has(r.key) || r.branch !== null) byKey.set(r.key, r);
  return [...byKey.values()];
}

/**
 * What a deploy gives the app: every variable of this app and kind with its secrets decrypted, sorted by name, and a stable hash of the set
 * (an HMAC under the install key, so a hash kept on a deployment cannot be used to guess a secret). The same set always has the same hash;
 * any change to a name, a value or whether it is secret changes it.
 */
export async function envVarsFor(db: DbOrTx, encryptionKey: Buffer, appId: string, kind: EnvironmentKind, urls: EnvUrls = {}, branch: string | null = null): Promise<{ vars: EnvEntry[]; hash: string }> {
  // A preview of branch X gets the general preview variables and X's own; for one name X's wins. Production, and a build with no branch, use only the general ones.
  const branchWanted = kind === "preview" && branch !== null ? or(isNull(envVar.branch), eq(envVar.branch, branch)) : isNull(envVar.branch);
  const rows = await db.select().from(envVar).where(and(eq(envVar.appId, appId), eq(envVar.kind, kind), branchWanted));
  const entries = mergeBranchRows(rows).map((r): EnvEntry => ({ key: r.key, value: r.secret ? decrypt(r.value, encryptionKey) : r.value, secret: r.secret }));
  // The app's cron secret (task 5.4) rides along as CRON_SECRET, unless the user has a variable of that name: theirs wins, so an app that
  // already checks its own secret keeps working. It is not a user variable: the env API never lists it. Production only: cron calls production.
  if (kind === "production" && !entries.some((e) => e.key === CRON_SECRET_ENV)) {
    const [cron] = await db.select({ secret: cronSecret.secret }).from(cronSecret).where(eq(cronSecret.appId, appId));
    if (cron) entries.push({ key: CRON_SECRET_ENV, value: decrypt(cron.secret, encryptionKey), secret: true });
  }
  // Attached data services (task 6.2), for production and previews alike. The user's own variable of that name wins.
  // Attached buckets (task 6.5) the same way: the storage endpoint is the public one, so it depends on `urls` (the server's mode).
  for (const s of [...await serviceEnvFor(db, encryptionKey, appId, kind), ...await bucketEnvFor(db, encryptionKey, appId, urls, kind)]) if (!entries.some((e) => e.key === s.key)) entries.push(s);
  // Flags (task 8.6): where to read them and the app's read-only token for this kind of environment. Runtime only (a build needs neither), the token masked like a secret.
  if (urls.flagsBaseUrl && urls.flagsToken) {
    const url = `${urls.flagsBaseUrl}/v1/flags/definitions?environment=${kind}`;
    for (const f of [{ key: FLAGS_URL_ENV, value: url, secret: false }, { key: FLAGS_TOKEN_ENV, value: urls.flagsToken, secret: true }]) if (!entries.some((e) => e.key === f.key)) entries.push({ ...f, runtimeOnly: true });
  }
  // Shared variables (task 8.2) linked to the app's project and to this kind of environment, last: anything set for this app wins, its own variables
  // and what is attached to it (the cron secret, a database's or bucket's variables), so an account-wide name cannot point an app away from its own data.
  const shared = await db.select({ key: sharedEnvVar.key, value: sharedEnvVar.value, secret: sharedEnvVar.secret }).from(sharedEnvVar)
    .innerJoin(sharedEnvVarProject, eq(sharedEnvVarProject.variableId, sharedEnvVar.id))
    .innerJoin(app, eq(app.projectId, sharedEnvVarProject.projectId))
    .where(and(eq(app.id, appId), sql`${kind} = any(${sharedEnvVar.environments})`));
  for (const s of shared) if (!entries.some((e) => e.key === s.key)) entries.push({ key: s.key, value: s.secret ? decrypt(s.value, encryptionKey) : s.value, secret: s.secret, shared: true });
  const vars = entries
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const hash = createHmac("sha256", encryptionKey).update(JSON.stringify(vars.map((v) => [v.key, v.value, v.secret]))).digest("hex");
  return { vars, hash };
}

/**
 * The set a deployment uses, read ONCE when its build starts: the set and its hash for the build, and the set encrypted for the row
 * (`deployment.envSnapshot`), so the deploy job starts the container with exactly this set and a rollback can start the old image with
 * the variables it had. A variable changed after this read applies to the next deploy.
 */
export async function snapshotEnv(db: DbOrTx, encryptionKey: Buffer, appId: string, kind: EnvironmentKind, urls: EnvUrls = {}, branch: string | null = null): Promise<{ vars: EnvEntry[]; hash: string; stored: string }> {
  // The flags token is made here, before the read, so the read itself changes nothing.
  const [owner] = urls.flagsBaseUrl ? await db.select({ id: app.id, organisationId: app.organisationId, projectId: app.projectId }).from(app).where(eq(app.id, appId)) : [];
  const flagsToken = owner ? (await ensureFlagsToken(db, encryptionKey, owner, kind, new Date())).token : undefined;
  const { vars, hash } = await envVarsFor(db, encryptionKey, appId, kind, { ...urls, flagsToken }, branch);
  return { vars, hash, stored: encrypt(JSON.stringify(vars), encryptionKey) };
}

/** The variables a deployment's row holds (no variables for a row from before they were kept, or when `stored` is null). */
export function varsOfSnapshot(stored: string | null, encryptionKey: Buffer | undefined): EnvEntry[] {
  if (stored === null) return [];
  if (!encryptionKey) throw new Error("The deployment holds environment variables but the job has no encryption key to read them.");
  return JSON.parse(decrypt(stored, encryptionKey)) as EnvEntry[];
}

/** Values of the secret variables: what the logs and diagnosis must mask (a plain variable is not hidden: it is shown in the dashboard too). */
export const secretValues = (vars: readonly EnvEntry[]): string[] => vars.filter((v) => v.secret).map((v) => v.value);

export const envRecord = (vars: readonly EnvEntry[]): Record<string, string> => Object.fromEntries(vars.map((v) => [v.key, v.value]));
