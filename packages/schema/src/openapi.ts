import { OpenAPIRegistry, OpenApiGeneratorV31 } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { brand, sessionCookieName } from "./brand.ts";
import { apiErrorSchema, errorStatus, type ErrorCode } from "./errors.ts";
import { errorDetailSchemas } from "./error-details.ts";
import { routeList } from "./routes/registry.ts";

/** Per operation id, what only the server and the clients know: the role a route needs, the `camp` commands that call it, the MCP tools that call it. Written into the document as `x-role`, `x-cli` and `x-mcp`. */
export type RouteExtras = Record<string, { role: string | null; cli: readonly string[]; mcp: readonly string[] }>;

type Responses = Record<string, { description: string; content?: Record<string, { schema: z.ZodType }> }>;

/** `conflict` to `ConflictDetail`, `rollback_target_unusable` to `RollbackTargetUnusableDetail`: stable names, because they become type names in generated clients. */
const detailName = (code: string): string => `${code.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("")}Detail`;

const errorResponses = (codes: readonly ErrorCode[]): Responses => {
  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of codes) {
    const status = errorStatus(code);
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  return Object.fromEntries(
    [...byStatus].map(([status, list]) => {
      const withDetail = list.filter((c) => c in errorDetailSchemas).map(detailName);
      const note = withDetail.length ? ` \`detail\` is shaped by the code (see \`x-error-details\`): ${withDetail.join(", ")}.` : "";
      return [
      String(status),
      { description: `Error. code is one of: ${list.join(", ")}.${note}`, content: { "application/json": { schema: apiErrorSchema } } },
    ];
    }),
  );
};

// The return type is written out so the declaration build can name it (otherwise TS2883).
export function generateOpenApi(version = "0.0.0", extras: RouteExtras = {}, cookieName: string = sessionCookieName): ReturnType<OpenApiGeneratorV31["generateDocument"]> {
  const registry = new OpenAPIRegistry();
  // One component per error code that has a detail, so a client generator can name the shapes.
  const detailRefs: Record<string, string> = {};
  for (const [code, schema] of Object.entries(errorDetailSchemas)) {
    const json: Record<string, unknown> = { ...z.toJSONSchema(schema, { io: "output", unrepresentable: "any" }) };
    delete json["$schema"];
    registry.registerComponent("schemas", detailName(code), json as never);
    detailRefs[code] = `#/components/schemas/${detailName(code)}`;
  }
  registry.registerComponent("securitySchemes", "bearerToken", { type: "http", scheme: "bearer" });
  registry.registerComponent("securitySchemes", "sessionCookie", { type: "apiKey", in: "cookie", name: cookieName });

  for (const r of routeList) {
    const security =
      r.access.kind === "public"
        ? []
        : r.access.kind === "session"
          ? [{ sessionCookie: [] }]
          : r.access.kind === "token"
            ? [{ bearerToken: [] }]
            : // A browser session passes any scope check; a token needs the scope.
            [{ sessionCookie: [] }, { bearerToken: r.access.kind === "scope" ? [r.access.scope] : [] }];
    const accessNote =
      r.access.kind === "public"
        ? "No sign-in needed."
        : r.access.kind === "session"
          ? "Signed-in person only; tokens are refused."
          : r.access.kind === "token"
            ? "A token only (any token, whatever its scopes); a browser session is refused."
            : r.access.kind === "scope"
            ? `Needs a session, or a token with the \`${r.access.scope}\` scope.`
            : "Needs a session or any valid token.";
    // One query parameter changes the answer's shape, which OpenAPI cannot say. So: a plan is always status 200 and always a DryRunPlan (its `dryRun` is the literal true,
    // which no normal answer has). Where the normal answer has another status (201, 202) the 200 is the plan alone; where it is also 200 the body is either, listed as
    // anyOf [the answer, DryRunPlan]. `x-dry-run` marks the operation for generators that want to model it.
    const dryRun = r.stateChanging ? " Add `?dryRun=true` to see what would happen without changing anything: the answer is then status 200 with a `DryRunPlan` (its `dryRun` is true)." : "";
    const ok = (description: string, schema: z.ZodType) => ({ description, content: { "application/json": { schema } } });
    // A dry run answers 200 with a plan. Where success is also 200, the body is one of the two.
    const success: Responses = r.stream
      ? {
          "200": {
            description: "A stream of server-sent events (`event:` name, then the JSON below as `data:`). The last event is `end`; then the server closes.",
            content: { "text/event-stream": { schema: z.union(Object.entries(r.stream.events).map(([event, data]) => z.object({ event: z.literal(event), data })) as unknown as [z.ZodType, z.ZodType]) } },
          },
        }
      : r.dryRunResponse && r.successStatus === 200
        ? { "200": ok("Success, or with dryRun=true the plan of what would happen.", z.union([r.response, r.dryRunResponse])) }
        : {
            [String(r.successStatus)]: ok("Success.", r.response),
            ...(r.dryRunResponse && { "200": ok("Dry run: what would happen. Nothing changed.", r.dryRunResponse) }),
          };

    registry.registerPath({
      method: r.method.toLowerCase() as "get" | "post" | "patch" | "delete",
      path: r.path,
      operationId: r.operationId,
      summary: r.summary,
      description: accessNote + dryRun,
      security,
      "x-required-scope": r.access.kind === "scope" ? r.access.scope : null,
      "x-access": r.access.kind,
      "x-state-changing": r.stateChanging,
      ...(extras[r.operationId] && { "x-role": extras[r.operationId]!.role, "x-cli": extras[r.operationId]!.cli, "x-mcp": extras[r.operationId]!.mcp }),
      ...(r.stateChanging && { "x-dry-run": { query: "dryRun", status: 200, schema: "#/components/schemas/DryRunPlan" } }),
      request: {
        params: r.params,
        query: r.query,
        ...(r.upload && {
          body: { required: true, content: { "multipart/form-data": { schema: z.object({ [r.upload.field]: z.string().meta({ type: "string", format: "binary" }) }) } } },
        }),
        ...(r.body && { body: { required: true, content: { "application/json": { schema: r.body } } } }),
      },
      responses: {
        ...success,
        ...errorResponses(r.errors),
      },
    } as unknown as Parameters<typeof registry.registerPath>[0]);
  }

  const doc = new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: "3.1.0",
    info: {
      title: `${brand.productName} API`,
      version,
      description: "Generated from the route contract in @onenomad/schema. Every error body is the ApiError shape.",
    },
    servers: [{ url: "/" }],
  });
  // Which component shapes an error's `detail`, by code. A code a newer server adds is simply not listed.
  return Object.assign(doc, { "x-error-details": detailRefs });
}
