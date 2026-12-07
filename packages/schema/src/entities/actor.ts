import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "./common.ts";

// `label` is what to show for the actor: the person's email, or the token's name. Null once that user or token has been deleted (the ids stay as they were).
const label = z.string().nullable().describe("What to show for this actor: the user's email, or the token's name. Null when the user or token no longer exists.");
export const userActorSchema = z.object({ type: z.literal("user"), userId: idSchema(idPrefixes.user).nullable(), label }).meta({ id: "UserActor" });
export const tokenActorSchema = z.object({ type: z.literal("token"), tokenId: idSchema(idPrefixes.token).nullable(), userId: idSchema(idPrefixes.user).nullable(), label }).meta({ id: "TokenActor" });
/** An actor of a kind a newer server has added. Keep it and show its `type`; do not fail. */
// Not `user` or `token`: a malformed user or token actor is a contract error, not a new kind.
export const otherActorSchema = z.looseObject({ type: z.string().min(1).refine((t) => t !== "user" && t !== "token") }).meta({ id: "OtherActor" });

// Who or what did something. A token always acts for the user it belongs to.
// An id is null once that user or token has been deleted: the record it made outlives it and keeps no dangling id.
// A tagged union is open in the same way an enum is (README, "Rules for clients"): the last member takes any other `type`.
export const actorSchema = z.union([userActorSchema, tokenActorSchema, otherActorSchema]).meta({ id: "Actor" });
export type Actor = z.infer<typeof actorSchema>;
export type KnownActor = z.infer<typeof userActorSchema> | z.infer<typeof tokenActorSchema>;
/** Narrows to an actor of a kind this version knows. */
export const isKnownActor = (a: Actor): a is KnownActor => a.type === "user" || a.type === "token";
