import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { defaultTokenScopes, tokenScopes } from "@onenomad/schema/entities/token";
import type { Token, TokenScope } from "@onenomad/schema/entities/token";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { hashSecret } from "./hash.ts";
import { token, user } from "../db/schema.ts";

// An agent may use a token many times a second; last-used is only rewritten when older than this.
export const TOKEN_LAST_USED_THROTTLE_MS = 60 * 1000;

/** What authorisation needs about a verified token. `projectIds` null means every project the user can reach. */
export interface TokenPrincipal {
  tokenId: string;
  userId: string;
  organisationId: string;
  scopes: TokenScope[];
  projectIds: string[] | null;
  isOwner: boolean;
}

export interface CreateTokenParams {
  organisationId: string;
  userId: string;
  name: string;
  scopes: readonly string[];
  projectIds: string[] | null;
  expiresAt: Date | null;
  createdFrom: "api" | "server";
  /** The token making this one, when a token does. */
  createdByTokenId?: string | null;
  /** Pass the request clock so list cursors (millisecond precision) round-trip exactly. */
  createdAt?: Date;
}

type TokenRow = typeof token.$inferSelect;
const iso = (d: Date | null) => (d ? d.toISOString() : null);
// The API shape of a token row (also used by api/tokens.ts). Never copies tokenHash.
export const toTokenEntity = (r: TokenRow): Token => ({
  id: r.id as Token["id"], organisationId: r.organisationId as Token["organisationId"], userId: r.userId as Token["userId"], name: r.name, scopes: r.scopes,
  projectIds: r.projectIds as Token["projectIds"], createdFrom: r.createdFrom, createdAt: r.createdAt.toISOString(),
  lastUsedAt: iso(r.lastUsedAt), expiresAt: iso(r.expiresAt), revokedAt: iso(r.revokedAt),
});

const refuse = (scope: string, message: string, hint: string) =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ path: "scopes", scope, message }] }, { message, hint }));

function assertScopes(scopes: readonly string[], createdFrom: "api" | "server") {
  for (const s of scopes) {
    if (!(tokenScopes as readonly string[]).includes(s)) {
      throw refuse(s, `The scope "${s}" is not a known token scope.`, `Use only: ${tokenScopes.join(", ")}.`);
    }
    if (createdFrom === "server" && !(defaultTokenScopes as readonly string[]).includes(s)) {
      throw refuse(s, `The scope "${s}" cannot be granted to a token created from the server.`,
        `Server-created tokens carry only: ${defaultTokenScopes.join(", ")}. Create a token with this scope from the app or API instead.`);
    }
  }
}

/** Returns the public entity plus the raw secret, once. Only its SHA-256 is stored. */
export async function createToken(db: DbOrTx, input: CreateTokenParams): Promise<Token & { secret: string }> {
  assertScopes(input.scopes, input.createdFrom);
  const secret = brand.tokenPrefix + randomBytes(32).toString("base64url");
  const [row] = await db.insert(token).values({
    id: newId(idPrefixes.token), organisationId: input.organisationId, userId: input.userId, name: input.name,
    tokenHash: hashSecret(secret), scopes: input.scopes as TokenScope[], projectIds: input.projectIds,
    createdFrom: input.createdFrom, createdByTokenId: input.createdByTokenId ?? null, expiresAt: input.expiresAt,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
  }).returning();
  return { ...toTokenEntity(row!), secret };
}

/** Null for any unknown, revoked or expired token. Refreshes last-used at most once a minute. */
// shortcut: tokens are found by hash alone, so an old `ndt_` token (made before the rename to `camp_`) still works; no prefix is checked. Add a prefix check only with that case kept.
export async function verifyToken(db: DbOrTx, raw: string): Promise<TokenPrincipal | null> {
  const now = new Date();
  const [row] = await db.select({ t: token, isOwner: user.isOwner }).from(token)
    .innerJoin(user, eq(user.id, token.userId))
    .where(and(
      eq(token.tokenHash, hashSecret(raw)),
      isNull(token.revokedAt),
      or(isNull(token.expiresAt), gt(token.expiresAt, now)),
    ));
  if (!row) return null;
  const { t } = row;
  const stale = new Date(now.getTime() - TOKEN_LAST_USED_THROTTLE_MS);
  if (!t.lastUsedAt || t.lastUsedAt < stale) {
    // Guarded again in SQL so concurrent first uses write once.
    await db.update(token).set({ lastUsedAt: now })
      .where(and(eq(token.id, t.id), or(isNull(token.lastUsedAt), lt(token.lastUsedAt, stale))));
  }
  return {
    tokenId: t.id, userId: t.userId, organisationId: t.organisationId,
    scopes: t.scopes, projectIds: t.projectIds, isOwner: row.isOwner,
  };
}

export async function listTokens(db: DbOrTx, input: { organisationId: string; userId: string }): Promise<Token[]> {
  const rows = await db.select().from(token)
    .where(and(eq(token.organisationId, input.organisationId), eq(token.userId, input.userId)))
    .orderBy(desc(token.createdAt), desc(token.id));
  return rows.map(toTokenEntity);
}

/**
 * Revoking again keeps the first revoked-at. Throws not_found when the token is not this user's. The tokens it made, and the ones those made, are revoked
 * with it: otherwise revoking a leaked token with `tokens:manage` would leave whatever it minted working.
 */
export async function revokeToken(
  db: DbOrTx, input: { tokenId: string; userId: string; organisationId: string; /** The app clock's now. */ now?: Date },
): Promise<Token> {
  const scope = and(eq(token.id, input.tokenId), eq(token.userId, input.userId), eq(token.organisationId, input.organisationId));
  const now = input.now ?? new Date();
  await db.update(token).set({ revokedAt: sql`coalesce(${token.revokedAt}, ${now})` }).where(scope);
  const [row] = await db.select().from(token).where(scope);
  if (!row) throw new ApiException(apiError("not_found"));
  await db.execute(sql`
    with recursive made as (
      select id from "token" where created_by_token_id = ${row.id}
      union select t.id from "token" t join made on t.created_by_token_id = made.id
    )
    update "token" set revoked_at = ${now} where id in (select id from made) and revoked_at is null`);
  return toTokenEntity(row);
}

export async function revokeTokensForUser(db: DbOrTx, userId: string): Promise<void> {
  await db.update(token).set({ revokedAt: new Date() }).where(and(eq(token.userId, userId), isNull(token.revokedAt)));
}
