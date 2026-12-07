import { z } from "zod";
import { errorCodes, type ErrorCode } from "../errors.ts";
import { idSchema } from "../entities/common.ts";
import type { IdPrefix } from "../ids.ts";
import type { TokenScope } from "../entities/token.ts";

// The contract's building block. A route is plain data: the server registers it, the SDK calls it,
// the CLI and MCP tools are built on the SDK, and openapi.ts documents it. Nothing else defines the API.

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

// Who may call a route.
//  public         nobody needs to be signed in
//  session        a signed-in person only; tokens are refused (missing_scope is not the right error: use forbidden)
//  token          a token only, any token, whatever its scopes or projects: a route that acts on the calling token itself; a browser session is refused
//  scope          a session, or a token carrying this scope
//  authenticated  a session or any valid token; reads only, row-level access still applies
export type RouteAccess =
  | { kind: "public" }
  | { kind: "session" }
  | { kind: "token" }
  | { kind: "scope"; scope: TokenScope }
  | { kind: "authenticated" };

export const access = {
  public: { kind: "public" } as RouteAccess,
  session: { kind: "session" } as RouteAccess,
  token: { kind: "token" } as RouteAccess,
  authenticated: { kind: "authenticated" } as RouteAccess,
  scope: (scope: TokenScope): RouteAccess => ({ kind: "scope", scope }),
};

const emptyObject = z.object({});
type EmptyObject = typeof emptyObject;

// `?dryRun=true` on every state-changing route (F20). The server answers 200 with a dryRunPlanSchema
// body and changes nothing. Built into defineRoute so no route can forget or reinvent it.
/**
 * A boolean in a query string. A caller passes a real boolean (`z.input` is `boolean`, so the SDK's types say so); on the wire it is the text
 * `true` or `false`, and that is what the server parses. Anything else is a validation error.
 */
export const queryBoolean = (description: string): z.ZodType<boolean, boolean> =>
  z
    .preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean())
    .meta({ type: "boolean", description }) as unknown as z.ZodType<boolean, boolean>;

export const dryRunQueryShape = { dryRun: queryBoolean("Say what would happen and change nothing.").optional() };

export const dryRunActionSchema = z.object({
  action: z.string().describe("What would be done, for example `create app` or `start container`."),
  target: z.string().describe("What it would be done to: a name, id or path."),
  detail: z.record(z.string(), z.json()).meta({ type: "object", additionalProperties: true }).optional(),
}).meta({ id: "DryRunAction" });
export const dryRunPlanSchema = z.object({
  dryRun: z.literal(true),
  summary: z.string(),
  wouldDo: z.array(dryRunActionSchema),
  warnings: z.array(z.string()),
}).meta({ id: "DryRunPlan", description: "What a request with `?dryRun=true` answers with, status 200, instead of doing anything. `dryRun` is always true: no normal answer has it." });
export type DryRunPlan = z.infer<typeof dryRunPlanSchema>;

// Lists share one paging shape. Pass nextCursor back as `cursor` to get the next page; null means the end.
export const pageQueryShape = {
  limit: z.coerce.number().int().min(1).max(100).default(50).describe("How many items to return, 1 to 100."),
  cursor: z.string().min(1).optional().describe("Opaque. Pass the previous page's `nextCursor` to get the next page; leave it out for the first."),
};
/** A page of items, newest first. `name` is the component's name in the OpenAPI document (for example `ProjectPage`). */
export const pageOf = <T extends z.ZodType>(item: T, name?: string) => {
  const page = z.object({ items: z.array(item), nextCursor: z.string().nullable().describe("Pass it as `cursor` to get the next page; null means this was the last.") });
  return name ? page.meta({ id: name }) : page;
};

/** What a delete answers: the id of what was deleted, typed by its prefix. */
export const deleted = <P extends IdPrefix>(prefix: P, name: string) => z.object({ id: idSchema(prefix), deleted: z.literal(true) }).meta({ id: name });

export const methodsThatChangeState = ["POST", "PATCH", "DELETE"] as const;

/**
 * A stream route's events. Each key is an SSE `event:` name and each value the schema of its JSON `data`.
 * `end` is always last: the server closes after it and a client stops reading at it. Every stream route also
 * has `log`. A stream route has no `response`.
 */
export type StreamSpec = { events: { log: z.ZodType; end: z.ZodType } & Record<string, z.ZodType> };
/** An upload route's one file: the multipart field the file travels in. Its other fields are not part of the contract. */
export type UploadSpec = { field: string };

export type Route<
  Id extends string = string,
  M extends HttpMethod = HttpMethod,
  Params extends z.ZodObject = z.ZodObject,
  Query extends z.ZodObject = z.ZodObject,
  Body extends z.ZodType | undefined = z.ZodType | undefined,
  Res extends z.ZodType = z.ZodType,
  Stream extends StreamSpec | null = StreamSpec | null,
  Upload extends UploadSpec | null = UploadSpec | null,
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
  /** An upload route has no `body`: it takes one file in this multipart field. */
  upload: Upload;
  bodyEncoding: Upload extends null ? "json" : "multipart";
  /** Success status and body. */
  successStatus: 200 | 201 | 202;
  response: Res;
  /** Set for a server-sent-events route, which answers `text/event-stream` with these events. */
  stream: Stream;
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
  Stream extends StreamSpec | null,
  Upload extends UploadSpec | null,
> = {
  operationId: Id;
  method: M;
  path: string;
  summary: string;
  access: RouteAccess;
  params?: Params;
  query?: Query;
  body?: Body;
  upload?: Upload;
  successStatus?: 200 | 201 | 202;
  /** Not for stream routes. */
  response?: Res;
  stream?: Stream;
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
  Res extends z.ZodType = z.ZodNever,
  const Stream extends StreamSpec | null = null,
  const Upload extends UploadSpec | null = null,
>(spec: Spec<Id, M, Params, Query, Body, Res, Stream, Upload>): Route<Id, M, Params, WithDryRun<M, Query>, Body, Res, Stream, Upload> {
  const stateChanging = spec.method !== "GET";
  const query = (spec.query ?? emptyObject) as z.ZodObject;
  const errors = new Set<ErrorCode>(["internal", ...(spec.errors ?? [])]);
  if (spec.access.kind !== "public") {
    errors.add("auth_required");
    errors.add("token_invalid");
    errors.add("session_expired");
  }
  if (spec.access.kind === "scope") errors.add("missing_scope");
  // forbidden can come from a role, from a token that is not allowed here, and (on any request that carries a cookie and changes
  // something) from the cross-site check: so every route that needs a sign-in or changes state declares it. Sign-in has it too (two-factor).
  if (spec.access.kind !== "public" || stateChanging) errors.add("forbidden");
  if (spec.params || spec.body || spec.query || spec.upload) errors.add("validation_failed");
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
    upload: spec.upload ?? null,
    bodyEncoding: spec.upload ? "multipart" : "json",
    successStatus: spec.successStatus ?? 200,
    response: spec.response ?? z.never(),
    stream: spec.stream ?? null,
    dryRunResponse: stateChanging ? dryRunPlanSchema : null,
    errors: errorCodes.filter((c) => errors.has(c)),
  };
  return route as unknown as Route<Id, M, Params, WithDryRun<M, Query>, Body, Res, Stream, Upload>;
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

/** A stream route's events as `{ name: schema }`; `never` for a route that is not a stream. */
export type StreamEvents<R extends { stream: StreamSpec | null }> = R["stream"] extends StreamSpec ? R["stream"]["events"] : never;
/** What a stream route sends, as `{ event: "log"; data: LogLine } | { event: "end"; data: ... }`. */
export type StreamEvent<R extends { stream: StreamSpec | null }> = {
  [K in keyof StreamEvents<R> & string]: { event: K; data: z.output<StreamEvents<R>[K]> };
}[keyof StreamEvents<R> & string];
