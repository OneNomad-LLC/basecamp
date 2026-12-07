import { z } from "zod";
import { createProjectInputSchema, importProjectInputSchema, projectImportedSchema, projectListItemSchema, projectSchema, updateProjectInputSchema } from "../entities/project.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, pageOf, pageQueryShape } from "./define.ts";

/** A project's id or slug. */
export const projectParams = z.object({ project: z.string().min(1).max(100).describe("Project id or slug.") });

export const create = defineRoute({
  operationId: "projectsCreate",
  method: "POST",
  path: "/v1/projects",
  summary: "Create a project.",
  access: access.scope("deploy"),
  body: createProjectInputSchema,
  successStatus: 201,
  response: projectSchema,
  errors: ["conflict"],
});

export const importRepository = defineRoute({
  operationId: "projectsImport",
  method: "POST",
  path: "/v1/projects/import",
  summary: "Import a GitHub repository as a new project, the way Vercel's \"Import Git Repository\" does, in one call: create the project (named `projectName`, else the repository's name), create the app in it from the repository (named `name`, else the repository's name) with its build settings, set its environment variables (production and preview, secrets encrypted) and only then queue the first deploy of the production branch, so the first build uses them. For an existing project use appsImport. Same rules as projectsCreate (the owner, or a token with the deploy scope and no project list). `?dryRun=true` lists everything it would create.",
  access: access.scope("deploy"),
  body: importProjectInputSchema,
  successStatus: 201,
  response: projectImportedSchema,
  errors: ["conflict", "github_error", "not_found"],
});

export const list = defineRoute({
  operationId: "projectsList",
  method: "GET",
  path: "/v1/projects",
  summary: "List the projects you can reach, each with its apps (id, slug, name, url and the status of the newest deployment), so an overview needs no further requests.",
  access: access.authenticated,
  query: z.object(pageQueryShape),
  response: pageOf(projectListItemSchema, "ProjectPage"),
});

export const get = defineRoute({
  operationId: "projectsGet",
  method: "GET",
  path: "/v1/projects/{project}",
  summary: "Get a project.",
  access: access.authenticated,
  params: projectParams,
  response: projectSchema,
});

export const update = defineRoute({
  operationId: "projectsUpdate",
  method: "PATCH",
  path: "/v1/projects/{project}",
  summary: "Rename a project. Its slug is stable and cannot change.",
  access: access.scope("deploy"),
  params: projectParams,
  body: updateProjectInputSchema,
  response: projectSchema,
  errors: ["conflict"],
});

export const remove = defineRoute({
  operationId: "projectsDelete",
  method: "DELETE",
  path: "/v1/projects/{project}",
  summary: "Delete a project and everything in it.",
  access: access.scope("delete"),
  params: projectParams,
  response: deleted(idPrefixes.project, "DeletedProject"),
});
