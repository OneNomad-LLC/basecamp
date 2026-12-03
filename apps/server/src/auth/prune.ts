import { and, isNotNull, lt, or, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { session, setupLink } from "../db/schema.ts";
import { SESSION_IDLE_LIFETIME_MS } from "./sessions.ts";

/** A row that can no longer be used is kept this long first, so "my session just ended" can still be looked into. */
export const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes sessions that ended (expired, revoked, or idle past their limit) and setup links that were used or expired,
 * once they have been dead for the grace period. `now` is the app clock. The worker calls this on its reap tick.
 */
export async function pruneAuthRows(db: DbOrTx, now: Date): Promise<{ sessions: number; setupLinks: number }> {
  const cutoff = new Date(now.getTime() - PRUNE_GRACE_MS);
  const idleCutoff = new Date(now.getTime() - SESSION_IDLE_LIFETIME_MS - PRUNE_GRACE_MS);
  const sessions = await db.delete(session).where(or(
    lt(session.expiresAt, cutoff),
    and(isNotNull(session.revokedAt), lt(session.revokedAt, cutoff)),
    lt(sql`coalesce(${session.lastUsedAt}, ${session.createdAt})`, idleCutoff),
  )).returning({ id: session.id });
  const links = await db.delete(setupLink).where(or(
    lt(setupLink.expiresAt, cutoff),
    and(isNotNull(setupLink.usedAt), lt(setupLink.usedAt, cutoff)),
  )).returning({ id: setupLink.id });
  return { sessions: sessions.length, setupLinks: links.length };
}
