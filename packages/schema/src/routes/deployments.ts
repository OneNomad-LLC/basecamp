import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { deploymentSchema, deploymentStatusSchema } from "../entities/deployment.ts";
import { branchNameSchema, environmentKindSchema } from "../entities/environment.ts";
import { access, defineRoute, pageOf, pageQueryShape } from "./define.ts";
import { appParams } from "./apps.ts";

export const deploymentParams = z.object({ deployment: idSchema(idPrefixes.deployment).describe("Deployment id.") });

export const create = defineRoute({
  operationId: "deploymentsCreate",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/deployments",
  summary: "Deploy a source archive: a new upload (`uploadId`), or the source of an earlier deployment of this app that is still kept (`fromDeploymentId`, a redeploy that rebuilds it with the app's current settings). Send exactly one. Returns at once with status queued; follow it with deploymentsGet or the log stream. A redeploy whose source is gone answers 409 `conflict`, reason `source_removed`.",
  access: access.scope("deploy"),
  params: appParams,
  // Production unless `preview` is sent. Strict: a client that sends a field this server does not know is told so, not silently given a production deploy.
  body: z.strictObject({
    uploadId: idSchema(idPrefixes.sourceUpload).optional().describe("A source upload of this app (uploadsCreate)."),
    preview: z.strictObject({ branch: branchNameSchema.describe("The branch, as given: its preview environment is made on the first deploy and keeps its own address.") }).optional()
      .describe("Deploy to this branch's preview environment instead of production. Previews use the preview variables and have their own address; production is untouched."),
    fromDeploymentId: idSchema(idPrefixes.deployment).optional().describe("An earlier deployment of this app whose source is still kept: it is built again with the app's settings as they are now. Retention keeps the sources of the live deployment, the ones that can still be rolled back to and the most recent failures."),
  }).refine((b) => (b.uploadId === undefined) !== (b.fromDeploymentId === undefined), { message: "Send exactly one of uploadId and fromDeploymentId." }),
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
  query: z.object({
    ...pageQueryShape,
    status: deploymentStatusSchema.optional().describe("Only deployments in this status."),
    environment: environmentKindSchema.optional().describe("Only deployments of this kind of environment: production, or any preview."),
  }),
  response: pageOf(deploymentSchema, "DeploymentPage"),
});

export const get = defineRoute({
  operationId: "deploymentsGet",
  method: "GET",
  path: "/v1/deployments/{deployment}",
  summary: "Get a deployment. A failed one carries `failure`: the failing step, the last log lines and the next action. The log lines (and any log text quoted in `failure.reason`) are left out, with `failure.logsHidden` true, for a caller who may not read logs.",
  access: access.authenticated,
  params: deploymentParams,
  response: deploymentSchema,
});

export const cancel = defineRoute({
  operationId: "deploymentsCancel",
  method: "POST",
  path: "/v1/deployments/{deployment}/cancel",
  summary: "Cancel a deployment that is still queued, building or starting. Traffic stays on the current version.",
  access: access.scope("deploy"),
  params: deploymentParams,
  response: deploymentSchema,
  errors: ["conflict"],
});
