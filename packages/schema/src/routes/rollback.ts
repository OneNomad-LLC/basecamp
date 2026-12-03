import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { deploymentSchema } from "../entities/deployment.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

export const rollback = defineRoute({
  operationId: "rollback",
  method: "POST",
  path: "/v1/projects/{project}/apps/{app}/rollback",
  summary: "Make a previous deployment live again without rebuilding. Returns the deployment now live.",
  access: access.scope("rollback"),
  params: appParams,
  body: z.object({
    deploymentId: idSchema(idPrefixes.deployment).optional().describe("Defaults to the deployment that was live before the current one."),
  }),
  response: deploymentSchema,
  errors: ["rollback_target_unusable", "conflict"],
});
