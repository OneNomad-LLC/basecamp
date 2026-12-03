import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, slug, timestamp } from "./common.ts";

export const projectSchema = z.object({
  id: idSchema(idPrefixes.project),
  organisationId: idSchema(idPrefixes.organisation),
  name: z.string().min(1).max(100),
  slug,
  createdAt: timestamp,
});
export type Project = z.infer<typeof projectSchema>;

export const createProjectInputSchema = z.object({
  name: projectSchema.shape.name,
  slug: slug.optional(), // derived from the name when omitted
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

export const updateProjectInputSchema = createProjectInputSchema.partial();
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;
