import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { deploymentSchema, deploymentStatusSchema } from "../entities/deployment.ts";
import { environmentKindSchema } from "../entities/environment.ts";
import { access, defineRoute, pageOf, pageQueryShape } from "./define.ts";
import { appParams } from "./apps.ts";

export const deploymentParams = z.object({ deploymentId: idSchema(idPrefixes.deployment) });

export const create = defineRoute({
  operationId: "deploymentsCreate",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/deployments",
  summary: "Deploy an uploaded source archive. Returns at once with status queued; follow it with deploymentsGet or the log stream.",
  access: access.scope("deploy"),
  params: appParams,
  body: z.object({
    uploadId: idSchema(idPrefixes.sourceUpload),
    environment: environmentKindSchema.default("production"),
  }),
  successStatus: 202,
  response: deploymentSchema,
  errors: ["conflict"],
});

export const list = defineRoute({
  operationId: "deploymentsList",
  method: "GET",
  path: "/v1/projects/{project}/apps/{app}/deployments",
  summary: "List an app's deployments, newest first. Failures carry no log lines for a caller who may not read logs (see deploymentsGet).",
  access: access.authenticated,
  params: appParams,
  query: z.object({ ...pageQueryShape, status: deploymentStatusSchema.optional() }),
  response: pageOf(deploymentSchema),
});

export const get = defineRoute({
  operationId: "deploymentsGet",
  method: "GET",
  path: "/v1/deployments/{deploymentId}",
  summary: "Get a deployment. A failed one carries `failure`: the failing step, the last log lines and the next action. The log lines (and any log text quoted in `failure.reason`) are left out, with `failure.logsHidden` true, for a caller who may not read logs.",
  access: access.authenticated,
  params: deploymentParams,
  response: deploymentSchema,
});

export const cancel = defineRoute({
  operationId: "deploymentsCancel",
  method: "POST",
  path: "/v1/deployments/{deploymentId}/cancel",
  summary: "Cancel a deployment that is still queued, building or starting. Traffic stays on the current version.",
  access: access.scope("deploy"),
  params: deploymentParams,
  response: deploymentSchema,
  errors: ["conflict"],
});
