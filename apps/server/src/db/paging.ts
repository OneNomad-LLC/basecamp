import { and, eq, lt, or, type AnyColumn, type SQL } from "drizzle-orm";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";

// Paging for every list endpoint: newest first, and the cursor is the last row's (createdAt, id). `created_at` columns
// have millisecond precision (see db/schema.ts), so the cursor, which carries milliseconds, matches the stored value exactly.

const encodeCursor = (r: { createdAt: Date; id: string }) => Buffer.from(JSON.stringify([r.createdAt.toISOString(), r.id])).toString("base64url");

/** The extra `where` condition for `cursor`, or undefined when there is none. Throws validation_failed for a bad cursor. */
export function afterCursor(createdAtCol: AnyColumn, idCol: AnyColumn, cursor: string | undefined): SQL | undefined {
  if (!cursor) return undefined;
  try {
    const [iso, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [string, string];
    const at = new Date(iso);
    if (typeof id === "string" && !Number.isNaN(at.getTime())) return or(lt(createdAtCol, at), and(eq(createdAtCol, at), lt(idCol, id)));
  } catch { /* fall through */ }
  throw new ApiException(apiError("validation_failed", { reason: "bad_cursor", field: "cursor" }, { message: "The cursor is not valid.", hint: "Start again without a cursor." }));
}

/** Select `limit + 1` rows ordered by createdAt desc, id desc, then pass them here. */
export function pageOfRows<R extends { createdAt: Date; id: string }, T>(rows: R[], limit: number, map: (r: R) => T): { items: T[]; nextCursor: string | null } {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { items: page.map(map), nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}
