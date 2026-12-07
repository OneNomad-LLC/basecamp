import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { projectRoles } from "./project-role.ts";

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

// The owner's users list: each person with the projects they are a member of.
export const userListItemSchema = userSchema.extend({
  projects: z.array(z.object({
    project: z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() }).meta({ id: "UserProjectRef" }),
    role: openEnum(projectRoles),
  }).meta({ id: "UserProject" })),
}).meta({ id: "UserListItem" });
export type UserListItem = z.infer<typeof userListItemSchema>;
