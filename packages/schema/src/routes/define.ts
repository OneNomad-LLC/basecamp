import { z } from "zod";
import { errorCodes, type ErrorCode } from "../errors.ts";
import type { TokenScope } from "../entities/token.ts";

// The contract's building block. A route is plain data: the server registers it, the SDK calls it,
// the CLI and MCP tools are built on the SDK, and openapi.ts documents it. Nothing else defines the API.

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

// Who may call a route.
//  public         nobody needs to be signed in
//  session        a signed-in person only; tokens are refused (missing_scope is not the right error: use forbidden)
//  scope          a session, or a token carrying this scope
//  authenticated  a session or any valid token; reads only, row-level access still applies
export type RouteAccess =
  | { kind: "public" }
  | { kind: "session" }
  | { kind: "scope"; scope: TokenScope }
  | { kind: "authenticated" };

export const access = {
  public: { kind: "public" } as RouteAccess,
  session: { kind: "session" } as RouteAccess,
  authenticated: { kind: "authenticated" } as RouteAccess,
  scope: (scope: TokenScope): RouteAccess => ({ kind: "scope", scope }),
};

const emptyObject = z.object({});
type EmptyObject = typeof emptyObject;

// `?dryRun=true` on every state-changing route (F20). The server answers 200 with a dryRunPlanSchema
// body and changes nothing. Built into defineRoute so no route can forget or reinvent it.
export const dryRunQueryShape = { dryRun: z.stringbool().optional().meta({ type: "boolean", description: "Say what would happen and change nothing." }) };

export const dryRunActionSchema = z.object({
  action: z.string().describe("What would be done, for example `create app` or `start container`."),
  target: z.string().describe("What it would be done to: a name, id or path."),
  detail: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true }).optional(),
});
export const dryRunPlanSchema = z.object({
  dryRun: z.literal(true),
  summary: z.string(),
  wouldDo: z.array(dryRunActionSchema),
  warnings: z.array(z.string()),
});
export type DryRunPlan = z.infer<typeof dryRunPlanSchema>;

// Lists share one paging shape. Pass nextCursor back as `cursor` to get the next page; null means the end.
export const pageQueryShape = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).optional(),
};
export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const deletedSchema = z.object({ id: z.string(), deleted: z.literal(true) });

export const methodsThatChangeState = ["POST", "PATCH", "DELETE"] as const;

export type Route<
  Id extends string = string,
  M extends HttpMethod = HttpMethod,
  Params extends z.ZodObject = z.ZodObject,
  Query extends z.ZodObject = z.ZodObject,
  Body extends z.ZodType | undefined = z.ZodType | undefined,
  Res extends z.ZodType = z.ZodType,
> = {
  /** Stable. The SDK method name and the CLI/MCP command are derived from it. */
  operationId: Id;
  method: M;
  /** Under /v1, with `{name}` path parameters (OpenAPI style). Use toFastifyPath() to register it. */
  path: string;
  summary: string;
  access: RouteAccess;
  /** True for every method but GET. These routes accept ?dryRun=true. */
  stateChanging: M extends "GET" ? false : true;
  params: Params;
  /** Includes `dryRun` when the route changes state. */
  query: Query;
  body: Body;
  bodyEncoding: "json" | "multipart";
  /** Success status and body. */
  successStatus: 200 | 201 | 202;
  response: Res;
  /** For a stream route, `response` is the shape of one event's data. */
  stream: "sse" | null;
  /** Answer to ?dryRun=true; null on routes that change nothing. */
  dryRunResponse: M extends "GET" ? null : typeof dryRunPlanSchema;
  /** Error codes this route can return (all with apiErrorSchema bodies). */
  errors: readonly ErrorCode[];
};

type Spec<
  Id extends string,
  M extends HttpMethod,
  Params extends z.ZodObject,
  Query extends z.ZodObject,
  Body extends z.ZodType | undefined,
  Res extends z.ZodType,
> = {
  operationId: Id;
  method: M;
  path: string;
  summary: string;
  access: RouteAccess;
  params?: Params;
  query?: Query;
  body?: Body;
  bodyEncoding?: "json" | "multipart";
  successStatus?: 200 | 201 | 202;
  response: Res;
  stream?: "sse";
  /** Codes beyond the ones every route of this shape gets automatically. */
  errors?: readonly ErrorCode[];
};

type WithDryRun<M extends HttpMethod, Query extends z.ZodObject> = M extends "GET"
  ? Query
  : z.ZodObject<Query["shape"] & typeof dryRunQueryShape>;

export function defineRoute<
  const Id extends string,
  const M extends HttpMethod,
  Params extends z.ZodObject = EmptyObject,
  Query extends z.ZodObject = EmptyObject,
  Body extends z.ZodType | undefined = undefined,
  Res extends z.ZodType = z.ZodType,
>(spec: Spec<Id, M, Params, Query, Body, Res>): Route<Id, M, Params, WithDryRun<M, Query>, Body, Res> {
  const stateChanging = spec.method !== "GET";
  const query = (spec.query ?? emptyObject) as z.ZodObject;
  const errors = new Set<ErrorCode>(["internal", ...(spec.errors ?? [])]);
  if (spec.access.kind !== "public") {
    errors.add("auth_required");
    errors.add("token_invalid");
    errors.add("session_expired");
  }
  if (spec.access.kind === "scope") errors.add("missing_scope");
  if (spec.access.kind === "session") errors.add("forbidden");
  if (spec.params || spec.body || spec.query) errors.add("validation_failed");
  if (spec.params && spec.access.kind !== "public") errors.add("not_found");
  if (spec.access.kind === "public" && stateChanging) errors.add("rate_limited");
  const route = {
    operationId: spec.operationId,
    method: spec.method,
    path: spec.path,
    summary: spec.summary,
    access: spec.access,
    stateChanging,
    params: spec.params ?? emptyObject,
    query: stateChanging ? query.extend(dryRunQueryShape) : query,
    body: spec.body,
    bodyEncoding: spec.bodyEncoding ?? "json",
    successStatus: spec.successStatus ?? 200,
    response: spec.response,
    stream: spec.stream ?? null,
    dryRunResponse: stateChanging ? dryRunPlanSchema : null,
    errors: errorCodes.filter((c) => errors.has(c)),
  };
  return route as unknown as Route<Id, M, Params, WithDryRun<M, Query>, Body, Res>;
}

/** `/v1/projects/{project}` to `/v1/projects/:project`, for registering with fastify. */
export const toFastifyPath = (path: string): string => path.replace(/\{(\w+)\}/g, ":$1");

/** Fills `{name}` placeholders, URL-encoding each value. Throws if a value is missing. */
export function fillPath(path: string, params: Record<string, string>): string {
  return path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`Missing path parameter "${name}" for ${path}`);
    return encodeURIComponent(value);
  });
}

// Type helpers for the server and SDK.
export type RouteParams<R extends { params: z.ZodObject }> = z.input<R["params"]>;
export type RouteQuery<R extends { query: z.ZodObject }> = z.input<R["query"]>;
export type RouteBody<R extends { body: z.ZodType | undefined }> = R["body"] extends z.ZodType ? z.input<R["body"]> : never;
export type RouteResponse<R extends { response: z.ZodType }> = z.output<R["response"]>;
