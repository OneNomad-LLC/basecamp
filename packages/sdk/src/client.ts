import { apiErrorSchema } from "@nomad-deploy/schema/errors";
import { dryRunPlanSchema, fillPath, type DryRunPlan, type RouteBody, type RouteParams, type RouteQuery, type RouteResponse } from "@nomad-deploy/schema/routes/define";
import { routeList, type AnyRoute } from "@nomad-deploy/schema/routes/registry";
import type { z } from "zod";
import { NomadApiError, NomadContractError, NomadNetworkError, NomadUnexpectedResponseError } from "./errors.ts";
import { encodeUpload, type UploadFile } from "./multipart.ts";
import { parseSse } from "./sse.ts";

// Everything here is derived from the route contract in @nomad-deploy/schema. A route added to the
// contract's routeList gets a typed method with no change in this file.

export interface ClientOptions {
  /** Server address, for example `https://deploy.example.com`. Routes already start with `/v1`. */
  baseUrl: string;
  /** A token, sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Your own fetch, for retries, caching or tests. Defaults to the global one. */
  fetch?: typeof fetch;
  userAgent?: string;
  /** Check every response against the route's schema. Default true. Per-call `validate` wins. */
  validate?: boolean;
}

type Empty = Record<never, never>;
type Part<K extends string, T> = Empty extends T ? { [P in K]?: T } : { [P in K]: T };

/** A multipart route's body: the file and its name (the contract only says "binary"). */
export type UploadBody = UploadFile;
type BodyOf<R extends AnyRoute> = RouteBody<R> extends { file: string } ? UploadBody : RouteBody<R>;
type BodyPart<R extends AnyRoute> = [RouteBody<R>] extends [never] ? unknown : Part<"body", BodyOf<R>>;

type BaseOptions<R extends AnyRoute> = {
  /** Abort the request, or end a stream. */
  signal?: AbortSignal;
  /** Override the client's response validation for this call. */
  validate?: boolean;
} & Part<"params", RouteParams<R>> & Part<"query", Omit<RouteQuery<R>, "dryRun">> & BodyPart<R>;

export type StreamEnd = { reason: "finished" | "failed" | "cancelled" };
export type StreamEvent<R extends AnyRoute> =
  | { event: "log"; data: RouteResponse<R> }
  | { event: "end"; data: StreamEnd };

// shortcut: the contract types `stream` as "sse" | null, not per route, so stream routes are listed here.
// A test fails if this list and the contract disagree. Upgrade when defineRoute keeps `stream` literal.
export const streamOperationIds = ["deploymentLogStream", "runtimeLogStream"] as const;
type StreamId = (typeof streamOperationIds)[number];

type Args<O> = Empty extends O ? [options?: O] : [options: O];

/** A read: options in, response out. */
type Read<R extends AnyRoute> = (...args: Args<BaseOptions<R>>) => Promise<RouteResponse<R>>;
/** A state-changing route: `dryRun: true` answers with the plan instead and changes nothing. */
type Write<R extends AnyRoute> = {
  (options: BaseOptions<R> & { dryRun: true }): Promise<DryRunPlan>;
  (...args: Args<BaseOptions<R> & { dryRun?: false }>): Promise<RouteResponse<R>>;
  (options: BaseOptions<R> & { dryRun: boolean }): Promise<DryRunPlan | RouteResponse<R>>;
};
/** A stream route: iterate for events; ends on the `end` event or when `signal` aborts. */
type Stream<R extends AnyRoute> = (...args: Args<BaseOptions<R>>) => AsyncIterable<StreamEvent<R>>;

export type Method<R extends AnyRoute> = R["operationId"] extends StreamId ? Stream<R> : R["stateChanging"] extends true ? Write<R> : Read<R>;

export type CallOptions<R extends AnyRoute> = BaseOptions<R> & { dryRun?: boolean };

export type Client = { [R in AnyRoute as R["operationId"]]: Method<R> };

interface Opts { params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown; dryRun?: boolean; signal?: AbortSignal; validate?: boolean }

const excerpt = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}...` : text).replace(/\s+/g, " ").trim();

export function createClient(options: ClientOptions): Client {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  const send = async (route: AnyRoute, opts: Opts, accept: string) => {
    const path = fillPath(route.path, opts.params ?? {});
    const url = new URL(base + path);
    const query: Record<string, unknown> = { ...opts.query, ...(opts.dryRun ? { dryRun: true } : {}) };
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      for (const item of Array.isArray(v) ? v : [v]) url.searchParams.append(k, String(item));
    }
    const headers: Record<string, string> = { accept, "user-agent": options.userAgent ?? "nomad-deploy-sdk" };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    const init: RequestInit & { duplex?: "half" } = { method: route.method, headers, signal: opts.signal };
    if (route.body && opts.body !== undefined) {
      if (route.bodyEncoding === "multipart") {
        const encoded = encodeUpload(opts.body as UploadFile);
        init.body = encoded.body;
        Object.assign(headers, encoded.headers);
        if (encoded.streaming) init.duplex = "half";
      } else {
        init.body = JSON.stringify(opts.body);
        headers["content-type"] = "application/json";
      }
    }
    let res: Response;
    try {
      res = await doFetch(url, init);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      throw new NomadNetworkError(url.origin, e);
    }
    const requestId = res.headers.get("x-request-id") ?? undefined;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let json: unknown;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      const parsed = apiErrorSchema.safeParse(json);
      if (parsed.success) throw new NomadApiError(parsed.data, requestId);
      throw new NomadUnexpectedResponseError("The server answered with an error that is not in the API's error format", res.status, excerpt(text), requestId);
    }
    return { res, requestId };
  };

  const check = (route: AnyRoute, schema: z.ZodType, value: unknown, requestId: string | undefined, validate: boolean) => {
    if (!validate) return value;
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    throw new NomadContractError(route.operationId, r.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`), requestId);
  };

  const call = async (route: AnyRoute, opts: Opts) => {
    const validate: boolean = opts.validate ?? options.validate ?? true;
    const { res, requestId } = await send(route, opts, "application/json");
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch {
      throw new NomadUnexpectedResponseError("The server answered with something that is not JSON", res.status, excerpt(text), requestId);
    }
    return check(route, opts.dryRun ? dryRunPlanSchema : route.response, json, requestId, validate);
  };

  async function* stream(route: AnyRoute, opts: Opts) {
    const validate: boolean = opts.validate ?? options.validate ?? true;
    const { res, requestId } = await send(route, opts, "text/event-stream");
    if (!res.body) throw new NomadUnexpectedResponseError("The server answered a stream route with no body", res.status, "", requestId);
    try {
      for await (const msg of parseSse(res.body)) {
        let data: unknown;
        try { data = JSON.parse(msg.data); } catch {
          throw new NomadUnexpectedResponseError(`The server sent a "${msg.event}" event that is not JSON`, res.status, excerpt(msg.data), requestId);
        }
        if (msg.event === "log") {
          yield { event: "log", data: check(route, route.response, data, requestId, validate) };
        } else if (msg.event === "end") {
          yield { event: "end", data: data as StreamEnd };
          return;
        }
      }
    } catch (e) {
      if (opts.signal?.aborted) return; // the caller asked to stop
      throw e;
    }
  }

  return Object.fromEntries(
    routeList.map((route) => [
      route.operationId,
      (opts: Opts = {}) => (route.stream === "sse" ? stream(route, opts) : call(route, opts)),
    ]),
  ) as unknown as Client;
}
