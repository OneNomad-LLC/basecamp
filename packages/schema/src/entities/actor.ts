import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "./common.ts";

// Who or what did something. A token always acts for the user it belongs to.
export const actorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user"), userId: idSchema(idPrefixes.user) }),
  z.object({ type: z.literal("token"), tokenId: idSchema(idPrefixes.token), userId: idSchema(idPrefixes.user) }),
]);
export type Actor = z.infer<typeof actorSchema>;
