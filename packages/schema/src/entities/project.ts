import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { appSchema, importAppInputSchema, importedAppSchema } from "./app.ts";
import { idSchema, slug, timestamp } from "./common.ts";
import { deploymentStatuses } from "./deployment.ts";

export const projectSchema = z.object({
  id: idSchema(idPrefixes.project),
  organisationId: idSchema(idPrefixes.organisation),
  name: z.string().trim().min(1).max(100),
  slug,
  createdAt: timestamp,
}).meta({ id: "Project" });
export type Project = z.infer<typeof projectSchema>;

// What a projects overview needs of each app, so it takes one request instead of one per project and one per app.
export const projectAppSchema = z.object({
  id: appSchema.shape.id,
  slug: appSchema.shape.slug,
  name: appSchema.shape.name,
  url: appSchema.shape.url,
  downSince: appSchema.shape.downSince,
  latestDeploymentStatus: openEnum(deploymentStatuses).nullable().describe("The status of the app's newest deployment: `live` while it serves, `building` or `failed` when a newer one is in progress or went wrong (`url` is still set while an older one serves). Null when the app was never deployed."),
}).meta({ id: "ProjectApp" });
export type ProjectApp = z.infer<typeof projectAppSchema>;
export const projectListItemSchema = projectSchema.extend({ apps: z.array(projectAppSchema).describe("The project's apps, oldest first.") }).meta({ id: "ProjectListItem" });
export type ProjectListItem = z.infer<typeof projectListItemSchema>;

export const createProjectInputSchema = z.object({
  name: projectSchema.shape.name,
  slug: slug.optional(), // derived from the name when omitted
}).meta({ id: "CreateProjectInput" });
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

// Only the name. A slug is stable (addresses, commands and saved links use it), so it is not an input here and
// sending one is a validation error, not silently ignored.
export const updateProjectInputSchema = z.strictObject({ name: projectSchema.shape.name.optional() }).meta({ id: "UpdateProjectInput" });
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;

// One call for "Import Git Repository" (as Vercel does): the project too, then the app, its variables and the first deploy.
export const importProjectInputSchema = importAppInputSchema.extend({
  projectName: projectSchema.shape.name.optional().describe("The new project's name. Defaults to the repository's name. Its slug comes from it."),
}).meta({ id: "ImportProjectInput" });
export type ImportProjectInput = z.infer<typeof importProjectInputSchema>;

export const projectImportedSchema = importedAppSchema.extend({ project: projectSchema }).meta({ id: "ProjectImported" });
