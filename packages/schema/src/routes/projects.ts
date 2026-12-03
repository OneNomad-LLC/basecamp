import { z } from "zod";
import { createProjectInputSchema, projectListItemSchema, projectSchema, updateProjectInputSchema } from "../entities/project.ts";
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
