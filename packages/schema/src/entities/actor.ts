import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "./common.ts";

// Who or what did something. A token always acts for the user it belongs to.
// An id is null once that user or token has been deleted: the record it made outlives it and keeps no dangling id.
export const actorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), userId: idSchema(idPrefixes.user).nullable() }),
  z.object({ type: z.literal("token"), tokenId: idSchema(idPrefixes.token).nullable(), userId: idSchema(idPrefixes.user).nullable() }),
]);
export type Actor = z.infer<typeof actorSchema>;
