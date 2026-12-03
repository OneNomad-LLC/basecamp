import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, slug, timestamp } from "./common.ts";

export const projectSchema = z.object({
  id: idSchema(idPrefixes.project),
  organisationId: idSchema(idPrefixes.organisation),
  name: z.string().trim().min(1).max(100),
  slug,
  createdAt: timestamp,
}).meta({ id: "Project" });
export type Project = z.infer<typeof projectSchema>;

export const createProjectInputSchema = z.object({
  name: projectSchema.shape.name,
  slug: slug.optional(), // derived from the name when omitted
}).meta({ id: "CreateProjectInput" });
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

// Only the name. A slug is stable (addresses, commands and saved links use it), so it is not an input here and
// sending one is a validation error, not silently ignored.
export const updateProjectInputSchema = z.strictObject({ name: projectSchema.shape.name.optional() }).meta({ id: "UpdateProjectInput" });
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;
