import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

// The API shape only. The password hash and two-factor secret live in the database (task 1.6).
export const userSchema = z.object({
  id: idSchema(idPrefixes.user),
  organisationId: idSchema(idPrefixes.organisation),
  email: z.email(),
  isOwner: z.boolean(),
  twoFactorEnabled: z.boolean(),
  createdAt: timestamp,
}).meta({ id: "User" });
export type User = z.infer<typeof userSchema>;
