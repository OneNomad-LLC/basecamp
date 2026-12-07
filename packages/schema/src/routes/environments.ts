import { environmentListSchema } from "../entities/environment.ts";
import { idSchema } from "../entities/common.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { appParams } from "./apps.ts";

export const environmentParams = appParams.extend({ environment: idSchema(idPrefixes.environment).describe("The environment's id (environmentsList). A branch name can hold slashes, so it is not a path segment.") });

export const list = defineRoute({
  operationId: "environmentsList",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/environments",
  summary: "List an app's environments: production, then one preview per branch that was deployed, each with its branch, its address while it is live, its live deployment and when it last changed.",
  access: access.authenticated,
  params: appParams,
  response: environmentListSchema,
});

export const remove = defineRoute({
  operationId: "environmentsRemove",
  method: "DELETE",
  path: "/v1/projects/{project}/apps/{app}/environments/{environment}",
  summary: "Remove a preview environment: its containers, route, images, logs and sources, its deployments and the environment itself. Production is untouched and cannot be removed here (delete the app). The preview's address stops answering at once. A developer may do it; a token needs the `deploy` scope.",
  access: access.scope("deploy"),
  params: environmentParams,
  response: deleted(idPrefixes.environment, "DeletedEnvironment"),
  errors: ["conflict"],
});
