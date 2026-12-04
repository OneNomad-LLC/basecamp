import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { dryRunPlanSchema, toFastifyPath, type DryRunPlan, type Route, type RouteResponse, type StreamEvents } from "@onenomad/schema/routes/define";
import type { AnyRoute } from "@onenomad/schema/routes/registry";
import { authorize, type Principal, type Target } from "../auth/authorize.ts";
import { assertSameOrigin } from "./csrf.ts";
import type { Deps } from "./deps.ts";
import { issuesOf, validationFailed, type Issue } from "./errors.ts";
import { logError } from "../logger.ts";
import { resolvePrincipal } from "./principal.ts";
import { createRateLimiter, type RateLimitOptions } from "./ratelimit.ts";
import { openSse, type SseStream } from "./sse.ts";

const planMark = Symbol("dry-run plan");
/** What `ctx.plan()` returns. Return it from the handler. */
export interface PlanResult { readonly [planMark]: DryRunPlan }
const isPlan = (v: unknown): v is PlanResult => typeof v === "object" && v !== null && planMark in v;

export interface PlanInput {
  summary: string;
  wouldDo: DryRunPlan["wouldDo"];
  warnings?: string[];
}

/** What a handler gets. Everything is already validated; nothing needs parsing again. */
export interface Ctx<R extends AnyRoute> {
  /** Parsed with the route's zod schemas (defaults applied). */
  params: z.output<R["params"]>;
  query: z.output<R["query"]>;
  /** undefined when the route has no body, and for `multipart` routes (read those through `ctx.request`). */
  body: R["body"] extends z.ZodType ? z.output<R["body"]> : undefined;
  /** Null for public routes with no valid credential. Non-public routes never see null. */
  principal: Principal | null;
  deps: Deps;
  /** True when the request had `?dryRun=true` on a state-changing route. Then you must return `ctx.plan(...)`. */
  dryRun: boolean;
  /**
   * Check the caller may act on this row, then return the principal. Call once you know the row's organisation and project,
   * and BEFORE any write, audit, enqueue or dry-run output: the shell can only notice a forgotten call after the handler has
   * returned, when the change is already committed. `test/authorise-every-route.test.ts` walks every non-public route that
   * has path parameters and fails for one that does not call this, or that changes anything for a caller with no access.
   */
  authorize(target: Target): Promise<Principal>;
  /** The dry-run answer: validated, sent with status 200. Changes nothing. */
  plan(input: PlanInput): PlanResult;
  /** Open the SSE stream (stream routes only, after `authorize`). */
  stream(): SseStream<StreamEvents<R>>;
  /** Throws rate_limited when `key` has been used more than `max` times in `windowMs`. Key it by `ctx.ip` plus a name. */
  rateLimit(options: RateLimitOptions): void;
  /** The client address (X-Forwarded-For when config.trustProxy). */
  ip: string;
  /** The raw request and reply, for cookies (see cookie.ts) and multipart. Do not `reply.send` yourself: return the body. */
  request: FastifyRequest;
  reply: FastifyReply;
}

/** Return the response body (typed from the route's `response`), or `ctx.plan(...)`. Stream routes return nothing. */
export type Handler<R extends AnyRoute> = (ctx: Ctx<R>) => Promise<RouteResponse<R> | PlanResult | void>;

/** What an api file's default export receives. */
export type Registrar = <R extends AnyRoute>(route: R, handler: Handler<R>) => void;

const sameCaller = (a: Principal, b: Principal): boolean =>
  a.kind === b.kind && a.userId === b.userId && (a.kind !== "token" || (b.kind === "token" && a.tokenId === b.tokenId));

function bug(request: FastifyRequest, route: Route, what: string): never {
  request.log.error({ route: route.operationId, requestId: request.id }, `BUG in the handler for ${route.operationId}: ${what}`);
  throw new ApiException(apiError("internal"));
}

/** Builds `handle`. `handled` collects operation ids so start-up can warn about routes with no handler. */
export function createRegistrar(app: FastifyInstance, deps: Deps, handled: Set<string>): Registrar {
  const limit = createRateLimiter(deps.clock);
  return <R extends AnyRoute>(anyRoute: R, handler: Handler<R>) => {
    const route = anyRoute as unknown as Route;
    if (handled.has(route.operationId)) throw new Error(`Route ${route.operationId} has two handlers.`);
    handled.add(route.operationId);

    app.route({
      method: route.method,
      url: toFastifyPath(route.path),
      handler: async (request, reply) => {
        assertSameOrigin(request, deps.config);
        const principal = await resolvePrincipal(request, deps);
        const isPublic = route.access.kind === "public";
        if (!isPublic && !principal) throw new ApiException(apiError("auth_required"));

        let authorized = isPublic;
        let authorizedTarget: Target | null = null;
        let stream: SseStream | null = null;
        const doAuthorize = async (target: Target): Promise<Principal> => {
          if (!principal) throw new ApiException(apiError("auth_required"));
          await authorize(deps.db, principal, anyRoute, target);
          authorized = true;
          authorizedTarget = target;
          return principal;
        };
        // A stream outlives the request that was checked when it opened, so every heartbeat asks again: is it still the
        // same caller, with a credential that still works, and may it still do this to this row?
        const stillAllowed = async (): Promise<boolean> => {
          const now = await resolvePrincipal(request, deps);
          if (!now || !principal || !authorizedTarget || !sameCaller(now, principal)) return false;
          try {
            await authorize(deps.db, now, anyRoute, authorizedTarget);
            return true;
          } catch (e) {
            if (e instanceof ApiException) return false;
            throw e;
          }
        };

        // Routes with no path parameters are not about one project, so the shell can decide now.
        if (!authorized && principal && Object.keys(route.params.shape).length === 0) {
          await doAuthorize({ organisationId: principal.organisationId, projectId: null });
        }

        const issues: Issue[] = [];
        const parse = (where: Issue["in"], schema: z.ZodType | undefined, value: unknown): unknown => {
          if (!schema) return undefined;
          const r = schema.safeParse(value);
          if (r.success) return r.data;
          issues.push(...issuesOf(where, r.error));
          return undefined;
        };
        const params = parse("params", route.params, request.params);
        const query = parse("query", route.query, request.query);
        const body = route.bodyEncoding === "json" ? parse("body", route.body, request.body) : undefined;
        if (issues.length) throw validationFailed(issues);

        const dryRun = route.stateChanging && (query as { dryRun?: boolean }).dryRun === true;
        const ctx: Ctx<R> = {
          params, query, body, principal, deps, dryRun, request, reply, ip: request.ip,
          authorize: doAuthorize,
          rateLimit: limit,
          plan(input) {
            const r = dryRunPlanSchema.safeParse({ dryRun: true, summary: input.summary, wouldDo: input.wouldDo, warnings: input.warnings ?? [] });
            if (!r.success) bug(request, route, `ctx.plan() was given an invalid plan: ${r.error.message}`);
            return { [planMark]: r.data! };
          },
          stream() {
            if (!route.stream) bug(request, route, "ctx.stream() on a route that is not a stream route");
            if (!authorized) bug(request, route, "ctx.stream() before ctx.authorize()");
            if (stream) bug(request, route, "ctx.stream() called twice");
            stream = openSse(request, reply, deps.config.sseHeartbeatMs, route.access.kind === "public" ? undefined : stillAllowed);
            return stream;
          },
        } as Ctx<R>;

        let result: unknown;
        try {
          result = await handler(ctx);
        } catch (e) {
          const opened = stream as SseStream | null;
          if (!opened) throw e;
          // Headers are already sent, so there is no error body to give: log it and end the stream.
          logError(request.log, e, `stream ${route.operationId} failed`, { requestId: request.id });
          opened.close();
          return reply;
        }

        if (!authorized) bug(request, route, "returned without calling ctx.authorize(), so nothing checked who may do this");
        if (route.stream) {
          const opened = stream as SseStream | null;
          if (!opened) bug(request, route, "a stream route returned without calling ctx.stream()");
          opened!.close();
          return reply;
        }
        if (isPlan(result)) {
          if (!dryRun) bug(request, route, "returned a dry-run plan, but the request was not a dry run");
          return reply.code(200).send(result[planMark]);
        }
        if (dryRun) bug(request, route, "this was a dry run but the handler did not return ctx.plan(...), so it may have changed something");
        if (result === undefined) bug(request, route, "returned nothing");
        // A conditional GET the handler found unchanged (it set 304 and its ETag): no body.
        if (reply.statusCode === 304) return reply.send();
        return reply.code(route.successStatus).send(result);
      },
    });
  };
}
