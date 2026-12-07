import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { rolledBackDeploymentSchema } from "../entities/deployment.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

export const rollback = defineRoute({
  operationId: "appsRollback",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/rollback",
  summary: "Make a previous deployment live again without rebuilding. Returns the deployment now live, with a `note` when the app's saved settings differ from the ones that version runs with.",
  access: access.scope("rollback"),
  params: appParams,
  body: z.object({
    deploymentId: idSchema(idPrefixes.deployment).optional().describe("Defaults to the deployment that was live before the current one."),
  }),
  response: rolledBackDeploymentSchema,
  errors: ["rollback_target_unusable", "conflict"],
});
