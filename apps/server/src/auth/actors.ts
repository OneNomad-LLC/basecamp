import { inArray } from "drizzle-orm";
import type { KnownActor } from "@onenomad/schema/entities/actor";
import type { Id, idPrefixes } from "@onenomad/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { token, user } from "../db/schema.ts";
import type { Principal } from "./authorize.ts";

/** The actor columns a deployment row and an audit row both have. */
export interface ActorRow {
  actorType: "user" | "token";
  actorUserId: string | null;
  actorTokenId: string | null;
}

/** The actor columns a row gets when this principal creates or changes it. */
export const actorOf = (p: Principal): ActorRow => ({ actorType: p.kind === "token" ? "token" : "user", actorUserId: p.userId, actorTokenId: p.kind === "token" ? p.tokenId : null });

/** What to show for each actor: a user's email by user id, a token's name by token id. A deleted user or token is not in it. */
export interface ActorLabels {
  users: ReadonlyMap<string, string>;
  tokens: ReadonlyMap<string, string>;
}

/** Two queries at most, whatever the number of rows. */
export async function loadActorLabels(db: DbOrTx, rows: readonly ActorRow[]): Promise<ActorLabels> {
  const userIds = [...new Set(rows.flatMap((r) => (r.actorType === "user" && r.actorUserId ? [r.actorUserId] : [])))];
  const tokenIds = [...new Set(rows.flatMap((r) => (r.actorType === "token" && r.actorTokenId ? [r.actorTokenId] : [])))];
  const [users, tokens] = await Promise.all([
    userIds.length ? db.select({ id: user.id, label: user.email }).from(user).where(inArray(user.id, userIds)) : [],
    tokenIds.length ? db.select({ id: token.id, label: token.name }).from(token).where(inArray(token.id, tokenIds)) : [],
  ]);
  return { users: new Map(users.map((u) => [u.id, u.label])), tokens: new Map(tokens.map((t) => [t.id, t.label])) };
}

/** The one place an actor is put in the API's shape (deployments, audit events). */
export function toActor(r: ActorRow, labels: ActorLabels): KnownActor {
  const userId = r.actorUserId as Id<typeof idPrefixes.user> | null;
  if (r.actorType === "token") {
    return { type: "token", tokenId: r.actorTokenId as Id<typeof idPrefixes.token> | null, userId, label: (r.actorTokenId && labels.tokens.get(r.actorTokenId)) || null };
  }
  return { type: "user", userId, label: (userId && labels.users.get(userId)) || null };
}
