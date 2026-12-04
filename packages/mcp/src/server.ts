import { McpServer, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { Client } from "@onenomad/sdk/client";
import { z } from "zod";
import { callTool, createTools, type McpOptions } from "./tools.ts";

export type { DeployFolderInput, LocalMode, McpOptions, ToolContext, ToolDef } from "./tools.ts";
export { createTools } from "./tools.ts";

/**
 * The schema as the SDK wants it. Zod's own JSON Schema conversion refuses the contract's id types (`z.custom`), which
 * makes `tools/list` fail; the contract's OpenAPI document converts with `unrepresentable: "any"` (the id's `.meta()` then supplies its
 * pattern), so this does the same.
 */
function standard(schema: z.ZodType): StandardSchemaWithJSON {
  const json = (io: "input" | "output") => ({ target }: { target: string }) => {
    const json = z.toJSONSchema(schema, { io, unrepresentable: "any", target: target === "draft-07" || target === "openapi-3.0" ? target : "draft-2020-12" });
    delete json.$schema;
    return json;
  };
  return { "~standard": { ...schema["~standard"], jsonSchema: { input: json("input"), output: json("output") } } } as unknown as StandardSchemaWithJSON;
}

/**
 * A server with every tool registered, calling the API with `client` (which carries the caller's credentials). Make one per
 * request (remote, stateless) or one per process (stdio): it holds no state of its own.
 */
export function createMcpServer(client: Client, opts: McpOptions = {}): McpServer {
  const server = new McpServer({ name: opts.name ?? "basecamp", version: opts.version ?? "0.0.0" });
  for (const t of createTools(opts)) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: standard(t.input), outputSchema: standard(t.output), annotations: t.annotations },
      (args, ctx) => callTool(t, args, { client, signal: ctx.mcpReq?.signal }),
    );
  }
  return server;
}
