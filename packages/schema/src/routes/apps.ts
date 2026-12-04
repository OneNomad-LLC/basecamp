import { z } from "zod";
import { appSchema, appUpdatedSchema, createAppInputSchema, importAppInputSchema, importedAppSchema, syncAppInputSchema, updateAppInputSchema } from "../entities/app.ts";
import { deploymentSchema } from "../entities/deployment.ts";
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

export const importRepository = defineRoute({
  operationId: "appsImport",
  method: "POST",
  path: "/v1/projects/{project}/apps/import",
  summary: "Create an app from a GitHub repository the connected GitHub App can see, with its build settings and environment variables (production and preview, secrets encrypted, set before the first deploy is queued so the first build uses them), and deploy its production branch's latest commit. The repository is `owner/name` or its numeric id; one the app cannot see is 404 `not_found`.",
  access: access.scope("deploy"),
  params: projectParams,
  body: importAppInputSchema,
  successStatus: 201,
  response: importedAppSchema,
  errors: ["conflict", "github_error", "not_found"],
});

export const sync = defineRoute({
  operationId: "appsSync",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/sync",
  summary: "Deploy the latest commit of the production branch of an app whose source is a GitHub repository. Answers 409 `conflict` (reason `already_live`) when that commit is already live, unless `force` is true. Returns at once with status queued.",
  access: access.scope("deploy"),
  params: appParams,
  body: syncAppInputSchema,
  successStatus: 202,
  response: deploymentSchema,
  errors: ["conflict", "github_error", "not_found"],
});
