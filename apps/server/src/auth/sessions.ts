import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { session, user } from "../db/schema.ts";

// A session ends at the first of these. Idle is measured from last use, which getSession refreshes.
export const SESSION_ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days from sign-in
export const SESSION_IDLE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days without use
/** getSession rewrites last-used at most this often. */
export const SESSION_LAST_USED_THROTTLE_MS = 60 * 1000;

// 32 random bytes = 256 bits, so guessing is not practical and a fast hash is enough.
// The lookup is an indexed equality on the hash, not an in-code compare, so no timingSafeEqual
// is needed: the caller cannot choose the hash, only the token that produces it.
const hashToken = (raw: string) => createHash("sha256").update(raw).digest("hex");

export interface SessionWithUser {
  id: string;
  organisationId: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
  lastUsedAt: Date;
  user: { id: string; email: string; isOwner: boolean; twoFactorEnabled: boolean };
}

/** Returns the raw token once. Only its SHA-256 is stored. */
export async function createSession(
  db: DbOrTx,
  input: { userId: string; organisationId: string },
): Promise<{ token: string; id: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const id = newId(idPrefixes.session);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_ABSOLUTE_LIFETIME_MS);
  await db.insert(session).values({
    id, organisationId: input.organisationId, userId: input.userId,
    tokenHash: hashToken(token), createdAt: now, expiresAt, lastUsedAt: now,
  });
  return { token, id, expiresAt };
}

/** Null when the token is unknown, expired (absolute or idle) or revoked. Refreshes last-used when valid. */
export async function getSession(db: DbOrTx, rawToken: string): Promise<SessionWithUser | null> {
  const now = new Date();
  const idleCutoff = new Date(now.getTime() - SESSION_IDLE_LIFETIME_MS);
  const [row] = await db.select().from(session).where(and(
    eq(session.tokenHash, hashToken(rawToken)),
    isNull(session.revokedAt),
    gt(session.expiresAt, now),
    gt(sql`coalesce(${session.lastUsedAt}, ${session.createdAt})`, idleCutoff),
  ));
  if (!row) return null;
  // Written at most once a minute, like a token's last-used (the idle limit is days). Guarded again in SQL, and on
  // revoked_at, so concurrent first uses write once and a revoke is never undone.
  const stale = new Date(now.getTime() - SESSION_LAST_USED_THROTTLE_MS);
  const lastUsed = row.lastUsedAt ?? row.createdAt;
  if (lastUsed < stale) {
    await db.update(session).set({ lastUsedAt: now })
      .where(and(eq(session.id, row.id), isNull(session.revokedAt), lt(sql`coalesce(${session.lastUsedAt}, ${session.createdAt})`, stale)));
    row.lastUsedAt = now;
  }
  const [u] = await db.select({
    id: user.id, email: user.email, isOwner: user.isOwner, twoFactorEnabled: user.twoFactorEnabled,
  }).from(user).where(eq(user.id, row.userId));
  if (!u) return null;
  return {
    id: row.id, organisationId: row.organisationId, userId: row.userId,
    createdAt: row.createdAt, expiresAt: row.expiresAt, lastUsedAt: row.lastUsedAt ?? row.createdAt, user: u,
  };
}

export async function revokeSession(db: DbOrTx, rawToken: string): Promise<void> {
  await db.update(session).set({ revokedAt: new Date() })
    .where(and(eq(session.tokenHash, hashToken(rawToken)), isNull(session.revokedAt)));
}

export async function revokeAllSessionsForUser(db: DbOrTx, userId: string): Promise<void> {
  await db.update(session).set({ revokedAt: new Date() })
    .where(and(eq(session.userId, userId), isNull(session.revokedAt)));
}
