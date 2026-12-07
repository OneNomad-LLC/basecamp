import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { projectRoleSchema, projectRoles } from "./project-role.ts";

export const projectMemberSchema = z.object({
  organisationId: idSchema(idPrefixes.organisation),
  projectId: idSchema(idPrefixes.project),
  userId: idSchema(idPrefixes.user),
  role: projectRoleSchema,
  createdAt: timestamp,
});
export type ProjectMember = z.infer<typeof projectMemberSchema>;

export const setProjectMemberRoleInputSchema = z.object({ role: projectRoleSchema }).meta({ id: "SetMemberRoleInput" });
export type SetProjectMemberRoleInput = z.infer<typeof setProjectMemberRoleInputSchema>;

// A member as the members list shows them: who, and the role on this project.
export const memberSchema = z.object({
  user: z.object({ id: idSchema(idPrefixes.user), email: z.string() }).meta({ id: "MemberUser" }),
  role: openEnum(projectRoles),
  createdAt: timestamp,
}).meta({ id: "Member" });
export type Member = z.infer<typeof memberSchema>;
