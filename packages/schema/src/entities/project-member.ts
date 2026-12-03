import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";
import { projectRoleSchema } from "./project-role.ts";

export const projectMemberSchema = z.object({
  organisationId: idSchema(idPrefixes.organisation),
  projectId: idSchema(idPrefixes.project),
  userId: idSchema(idPrefixes.user),
  role: projectRoleSchema,
  createdAt: timestamp,
});
export type ProjectMember = z.infer<typeof projectMemberSchema>;

export const setProjectMemberRoleInputSchema = z.object({ role: projectRoleSchema });
export type SetProjectMemberRoleInput = z.infer<typeof setProjectMemberRoleInputSchema>;
