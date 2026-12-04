import { randomBytes } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { hashSecret } from "./hash.ts";
import { session, user } from "../db/schema.ts";

// A session ends at the first of these. Idle is measured from last use, which getSession refreshes.
export const SESSION_ABSOLUTE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000; // 30 days from sign-in
export const SESSION_IDLE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days without use
/** getSession rewrites last-used at most this often. */
export const SESSION_LAST_USED_THROTTLE_MS = 60 * 1000;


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
    tokenHash: hashSecret(token), createdAt: now, expiresAt, lastUsedAt: now,
  });
  return { token, id, expiresAt };
}

/** Null when the token is unknown, expired (absolute or idle) or revoked. Refreshes last-used when valid. */
export async function getSession(db: DbOrTx, rawToken: string): Promise<SessionWithUser | null> {
  const now = new Date();
  const idleCutoff = new Date(now.getTime() - SESSION_IDLE_LIFETIME_MS);
  const [row] = await db.select().from(session).where(and(
    eq(session.tokenHash, hashSecret(rawToken)),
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
    .where(and(eq(session.tokenHash, hashSecret(rawToken)), isNull(session.revokedAt)));
}

/** The id of the session this cookie value belongs to, for "every other session". Null for an unknown or revoked one. */
export async function sessionIdOf(db: DbOrTx, rawToken: string): Promise<string | null> {
  const [row] = await db.select({ id: session.id }).from(session).where(and(eq(session.tokenHash, hashSecret(rawToken)), isNull(session.revokedAt)));
  return row?.id ?? null;
}

/** Sessions that still work (not revoked, not past their absolute or idle limit), newest first. */
export async function listLiveSessions(db: DbOrTx, userId: string, now: Date = new Date()) {
  const idleCutoff = new Date(now.getTime() - SESSION_IDLE_LIFETIME_MS);
  return db.select().from(session).where(and(
    eq(session.userId, userId), isNull(session.revokedAt), gt(session.expiresAt, now),
    gt(sql`coalesce(${session.lastUsedAt}, ${session.createdAt})`, idleCutoff),
  )).orderBy(desc(session.createdAt), desc(session.id));
}

/** Ends every live session of the user but `exceptId`. Returns how many it ended. */
export async function revokeOtherSessions(db: DbOrTx, userId: string, exceptId: string | null): Promise<number> {
  const ended = await db.update(session).set({ revokedAt: new Date() })
    .where(and(eq(session.userId, userId), isNull(session.revokedAt), gt(session.expiresAt, new Date()), exceptId ? ne(session.id, exceptId) : undefined))
    .returning({ id: session.id });
  return ended.length;
}

export async function revokeAllSessionsForUser(db: DbOrTx, userId: string): Promise<void> {
  await db.update(session).set({ revokedAt: new Date() })
    .where(and(eq(session.userId, userId), isNull(session.revokedAt)));
}
