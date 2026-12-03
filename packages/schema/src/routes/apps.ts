import { z } from "zod";
import { appSchema, appUpdatedSchema, createAppInputSchema, updateAppInputSchema } from "../entities/app.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, pageOf, pageQueryShape } from "./define.ts";
import { projectParams } from "./projects.ts";

/** An app is addressed by its slug within a project (an id also works). */
export const appParams = projectParams.extend({ app: z.string().min(1).max(100).describe("App slug or id.") });

export const create = defineRoute({
  operationId: "appsCreate",
  method: "POST",
  path: "/v1/projects/{project}/apps",
  summary: "Create an app. Its slug is derived from the name and cannot change.",
  access: access.scope("deploy"),
  params: projectParams,
  body: createAppInputSchema,
  successStatus: 201,
  response: appSchema,
  errors: ["conflict"],
});

export const list = defineRoute({
  operationId: "appsList",
  method: "GET",
  path: "/v1/projects/{project}/apps",
  summary: "List the apps in a project.",
  access: access.authenticated,
  params: projectParams,
  query: z.object(pageQueryShape),
  response: pageOf(appSchema, "AppPage"),
});

export const get = defineRoute({
  operationId: "appsGet",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}",
  summary: "Get an app.",
  access: access.authenticated,
  params: appParams,
  response: appSchema,
});

export const update = defineRoute({
  operationId: "appsUpdate",
  method: "PATCH",
  path: "/v1/projects/{project}/apps/{app}",
  summary: "Change an app's name or settings. Fields left out are kept. Settings take effect on the next deploy (see appliesOnNextDeploy); the running version is not touched.",
  access: access.scope("deploy"),
  params: appParams,
  body: updateAppInputSchema,
  response: appUpdatedSchema,
});

export const remove = defineRoute({
  operationId: "appsDelete",
  method: "DELETE",
  path: "/v1/projects/{project}/apps/{app}",
  summary: "Delete an app, stopping it and removing its deployments.",
  access: access.scope("delete"),
  params: appParams,
  response: deleted(idPrefixes.app, "DeletedApp"),
});
