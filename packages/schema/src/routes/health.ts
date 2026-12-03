import { z } from "zod";
import { access, defineRoute } from "./define.ts";

export const health = defineRoute({
  operationId: "health",
  method: "GET",
  path: "/v1/health",
  summary: "Is the server up, and are its parts working. Always 200 while the API answers; read `status`.",
  access: access.public,
  response: z.object({
    status: z.enum(["ok", "degraded"]),
    version: z.string(),
    checks: z.record(z.string(), z.enum(["ok", "fail"])).describe("For example database, docker, proxy."),
  }),
});
