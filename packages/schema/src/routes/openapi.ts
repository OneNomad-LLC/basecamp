import { z } from "zod";
import { access, defineRoute } from "./define.ts";

export const openapi = defineRoute({
  operationId: "openapiGet",
  method: "GET",
  path: "/v1/openapi.json",
  summary: "This API as an OpenAPI 3.1 document, stamped with the server's version. Each operation also says the role it needs, its `camp` command and its MCP tools.",
  access: access.public,
  response: z.record(z.string(), z.unknown()).meta({ id: "OpenApiDocument", type: "object", additionalProperties: true, description: "An OpenAPI 3.1 document." }),
});
