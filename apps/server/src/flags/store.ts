import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { FLAGS_TOKEN_ENV, type Flag, type FlagDefinitions } from "@onenomad/schema/entities/flag";
import type { FlagDefinition } from "@onenomad/schema/flags/evaluate";
import { decrypt, encrypt } from "../crypto.ts";
import type { DbOrTx } from "../db/client.ts";
import { flag, flagEnvironment, flagToken } from "../db/schema.ts";

// Everything that reads or writes flag rows or the flags token. Not under src/api/, where every file is an api file.

export type FlagRow = typeof flag.$inferSelect;
export type FlagEnvironmentRow = typeof flagEnvironment.$inferSelect;
type Key = Parameters<typeof encrypt>[1];

const iso = (d: Date) => d.toISOString();

export const toFlag = (row: FlagRow, envs: FlagEnvironmentRow[]): Flag => {
  const { id, organisationId, projectId } = row as Pick<Flag, "id" | "organisationId" | "projectId">;
  return {
  id, organisationId, projectId,
  slug: row.slug, description: row.description, type: row.type, variants: row.variants,
  environments: environmentKinds.flatMap((kind) => {
    const e = envs.find((x) => x.flagId === row.id && x.environment === kind);
    return e ? [{ environment: kind, enabled: e.enabled, offVariant: e.offVariant, fallthrough: e.fallthrough, rules: e.rules, rollout: e.rollout, updatedAt: iso(e.updatedAt) }] : [];
  }),
  archivedAt: row.archivedAt ? iso(row.archivedAt) : null, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
  };
};

/** The flag in one environment, as the shared evaluator takes it. */
export const toDefinition = (row: FlagRow, e: FlagEnvironmentRow): FlagDefinition => ({
  slug: row.slug, type: row.type, variants: row.variants, enabled: e.enabled, offVariant: e.offVariant, fallthrough: e.fallthrough, rules: e.rules, rollout: e.rollout,
});

export async function environmentsOf(db: DbOrTx, ids: string[]): Promise<FlagEnvironmentRow[]> {
  return ids.length ? db.select().from(flagEnvironment).where(inArray(flagEnvironment.flagId, ids)) : [];
}

/** What an app is given: every flag of the project that is not archived, in one environment. `version` is a hash of the whole answer, so it moves exactly when a definition does. */
export async function loadDefinitions(db: DbOrTx, projectId: string, environment: EnvironmentKind): Promise<FlagDefinitions> {
  const rows = await db.select({ f: flag, e: flagEnvironment }).from(flag)
    .innerJoin(flagEnvironment, and(eq(flagEnvironment.flagId, flag.id), eq(flagEnvironment.environment, environment)))
    .where(and(eq(flag.projectId, projectId), isNull(flag.archivedAt))).orderBy(asc(flag.slug));
  const flags = rows.map((r) => toDefinition(r.f, r.e));
  const version = createHash("sha256").update(JSON.stringify(flags)).digest("hex").slice(0, 16);
  return { environment, version, flags };
}

// The flags token: random, shown to people who may read secrets, put into the app by a deploy. Looked up by the hash of the token.
export const FLAGS_TOKEN_PREFIX = "cfl_";
export const newFlagsToken = () => `${FLAGS_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
export const hashFlagsToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const flagsTokenNote = `Basecamp puts it into the app as ${FLAGS_TOKEN_ENV} at deploy. It can read this environment's flag definitions and nothing else.`;

interface Owner { id: string; organisationId: string; projectId: string }

/** The app's token for an environment, made on first use. A deploy calls this to inject `CAMP_FLAGS_TOKEN` (task 8.6). */
export async function ensureFlagsToken(db: DbOrTx, key: Key, app: Owner, environment: EnvironmentKind, now: Date): Promise<{ token: string; rotatedAt: Date | null }> {
  const existing = async () => {
    const [row] = await db.select().from(flagToken).where(and(eq(flagToken.appId, app.id), eq(flagToken.environment, environment)));
    return row ? { token: decrypt(row.secret, key), rotatedAt: row.rotatedAt } : null;
  };
  const found = await existing();
  if (found) return found;
  const token = newFlagsToken();
  await db.insert(flagToken).values({ appId: app.id, environment, organisationId: app.organisationId, projectId: app.projectId, tokenHash: hashFlagsToken(token), secret: encrypt(token, key), createdAt: now }).onConflictDoNothing();
  // Two first callers race on the primary key: the loser inserted nothing and reads the winner's row.
  const made = await existing();
  if (!made) throw new Error(`The flags token for app ${app.id} (${environment}) was not there after it was made.`);
  return made;
}

/** Replaces the token; the old one stops working at once. */
export async function rotateFlagsToken(db: DbOrTx, key: Key, app: Owner, environment: EnvironmentKind, now: Date): Promise<{ token: string; rotatedAt: Date }> {
  const token = newFlagsToken();
  const set = { tokenHash: hashFlagsToken(token), secret: encrypt(token, key), rotatedAt: now };
  await db.insert(flagToken).values({ appId: app.id, environment, organisationId: app.organisationId, projectId: app.projectId, createdAt: now, ...set })
    .onConflictDoUpdate({ target: [flagToken.appId, flagToken.environment], set });
  return { token, rotatedAt: now };
}

/**
 * Where an app's containers reach this server, for `CAMP_FLAGS_URL`: the public address (a domain or the server's IP, which a container reaches like anyone else).
 * A development server on localhost is not reachable from a container under that name, so it is given as Docker's name for the host.
 */
export function flagsBaseUrlFor(publicBaseUrl: string): string {
  const u = new URL(publicBaseUrl);
  if (["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) u.hostname = "host.docker.internal";
  return u.origin;
}

/** Whose token this is, or null for anything that is not a current flags token. */
export async function findFlagsToken(db: DbOrTx, token: string) {
  if (!token.startsWith(FLAGS_TOKEN_PREFIX)) return null;
  const [row] = await db.select({ appId: flagToken.appId, organisationId: flagToken.organisationId, projectId: flagToken.projectId, environment: flagToken.environment })
    .from(flagToken).where(eq(flagToken.tokenHash, hashFlagsToken(token)));
  return row ?? null;
}
