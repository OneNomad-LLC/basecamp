import { z } from "zod";

export const projectRoles = ["admin", "developer", "viewer"] as const;
export const projectRoleSchema = z.enum(projectRoles);
export type ProjectRole = z.infer<typeof projectRoleSchema>;
