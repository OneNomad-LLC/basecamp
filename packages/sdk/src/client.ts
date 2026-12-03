import { apiErrorSchema } from "@nomad-deploy/schema/errors";
import { dryRunPlanSchema, fillPath, type DryRunPlan, type RouteBody, type RouteParams, type RouteQuery, type RouteResponse, type StreamEvent } from "@nomad-deploy/schema/routes/define";
import { routeList, type AnyRoute } from "@nomad-deploy/schema/routes/registry";
import type { z } from "zod";
import {
  NomadApiError, NomadContractError, NomadError, NomadInvalidTokenError, NomadInvalidUrlError, NomadNetworkError, NomadRedirectError, NomadStreamClosedError, NomadTimeoutError, NomadUnexpectedResponseError,
} from "./errors.ts";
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
  /** Give up on a request that has not been fully answered after this many milliseconds (a `NomadTimeoutError`). Default none. Streams are never timed out. */
  timeoutMs?: number;
  /**
   * For an upload, instead of `timeoutMs`: give up when no byte has moved (sent, or the answer awaited after the last one) for this
   * many milliseconds. A slow link sending a large archive is never cut off while data flows. A body that is not a stream (a Blob or
   * bytes) cannot be watched, so for it this is the total time. Default none.
   */
  uploadIdleTimeoutMs?: number;
  /** A stream that sends nothing at all, not even a heartbeat, for this long is given up on (a `NomadStreamClosedError` with reason `silent`). Default 60 seconds; 0 turns it off. */
  streamIdleTimeoutMs?: number;
}

type Empty = Record<never, never>;
type Part<K extends string, T> = Empty extends T ? { [P in K]?: T } : { [P in K]: T };

/** An upload route's body: the file and its name. The route's `upload.field` says which multipart field carries it. */
export type UploadBody = UploadFile;
type BodyPart<R extends AnyRoute> = R["upload"] extends null
  ? [RouteBody<R>] extends [never] ? unknown : Part<"body", RouteBody<R>>
  : Part<"body", UploadBody>;

type BaseOptions<R extends AnyRoute> = {
  /** Abort the request, or end a stream. */
  signal?: AbortSignal;
  /** Override the client's response validation for this call. */
  validate?: boolean;
} & Part<"params", RouteParams<R>> & Part<"query", Omit<RouteQuery<R>, "dryRun">> & BodyPart<R>;

export type { StreamEvent };

/** What a call that is not a stream also takes: how long to wait for the whole answer, overriding the client's `timeoutMs`. */
type Timed<R extends AnyRoute> = BaseOptions<R> & { timeoutMs?: number };

type Args<O> = Empty extends O ? [options?: O] : [options: O];

/** A read: options in, response out. */
type Read<R extends AnyRoute> = (...args: Args<Timed<R>>) => Promise<RouteResponse<R>>;
/** A state-changing route: `dryRun: true` answers with the plan instead and changes nothing. */
type Write<R extends AnyRoute> = {
  (options: Timed<R> & { dryRun: true }): Promise<DryRunPlan>;
  (...args: Args<Timed<R> & { dryRun?: false }>): Promise<RouteResponse<R>>;
  (options: Timed<R> & { dryRun: boolean }): Promise<DryRunPlan | RouteResponse<R>>;
};
/** A stream route: iterate for events; ends on the `end` event or when `signal` aborts. */
type StreamMethod<R extends AnyRoute> = (...args: Args<BaseOptions<R>>) => AsyncIterable<StreamEvent<R>>;

export type Method<R extends AnyRoute> = R["stream"] extends null ? (R["stateChanging"] extends true ? Write<R> : Read<R>) : StreamMethod<R>;

export type CallOptions<R extends AnyRoute> = Timed<R> & { dryRun?: boolean };

export type Client = { [R in AnyRoute as R["operationId"]]: Method<R> };

interface Opts { progress?: () => void; params?: Record<string, string>; query?: Record<string, unknown>; body?: unknown; dryRun?: boolean; signal?: AbortSignal; validate?: boolean; timeoutMs?: number }

const excerpt = (text: string, max = 200) => (text.length > max ? `${text.slice(0, max)}...` : text).replace(/\s+/g, " ").trim();
/** What is kept of an error answer that is not in the API's format (a proxy's page): enough to see why. */
const ERROR_EXCERPT = 2000;
const DEFAULT_STREAM_IDLE_MS = 60_000;

/** The origin of `baseUrl` plus its path, or a `NomadInvalidUrlError` that does not quote the value (it may hold credentials). */
function checkBaseUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new NomadInvalidUrlError("it is not a URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new NomadInvalidUrlError(`it must start with http:// or https://, not ${url.protocol}//`);
  return raw;
}

/** Throws a `NomadInvalidTokenError` (that never quotes the token) unless every character may go in a header: printable ASCII, no space. */
export function assertUsableToken(token: string): void {
  const at = [...token].findIndex((c) => c < "!" || c > "~");
  if (at === -1 && token.length > 0) return;
  const c = [...token][at] ?? "";
  const kind = c === "\n" || c === "\r" ? "a line break" : c === " " || c === "\t" ? "a space" : c > "~" ? "a character outside plain ASCII" : "a control character";
  throw new NomadInvalidTokenError(token.length === 0 ? "it is empty" : `it contains ${kind} at position ${at + 1}`);
}

/** The body again, calling `tick` each time fetch asks for more of it (so each time bytes are moving). */
function withProgress(body: ReadableStream<Uint8Array>, tick: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const r = await reader.read();
      tick();
      if (r.done) c.close(); else c.enqueue(r.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

export function createClient(options: ClientOptions): Client {
  if (options.token) assertUsableToken(options.token);
  const base = checkBaseUrl(options.baseUrl).replace(/\/+$/, "");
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
    const init: RequestInit & { duplex?: "half" } = { method: route.method, headers, signal: opts.signal, redirect: "manual" };
    if ((route.upload || route.body) && opts.body !== undefined) {
      if (route.upload) {
        const encoded = encodeUpload(opts.body as UploadFile, route.upload.field);
        init.body = opts.progress && encoded.streaming ? withProgress(encoded.body as ReadableStream<Uint8Array>, opts.progress) : encoded.body;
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
    if (res.status >= 300 && res.status < 400) {
      // Not followed: a redirect would turn a POST into a GET and could send the token somewhere else.
      let location: string | null = null;
      try { const to = new URL(res.headers.get("location") ?? "", url); location = `${to.origin}${to.pathname}`; } catch { /* no usable location */ }
      await res.body?.cancel().catch(() => {});
      throw new NomadRedirectError(res.status, location);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      let json: unknown;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      const parsed = apiErrorSchema.safeParse(json);
      if (parsed.success) throw new NomadApiError(parsed.data, requestId, res.status);
      throw new NomadUnexpectedResponseError("The server answered with an error that is not in the API's error format", res.status, excerpt(text, ERROR_EXCERPT), requestId);
    }
    return { res, requestId };
  };

  const check = (route: AnyRoute, schema: z.ZodType, value: unknown, requestId: string | undefined, validate: boolean) => {
    if (!validate) return value;
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    throw new NomadContractError(route.operationId, r.error.issues.map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`), requestId);
  };

  /** A call that is not a stream, bounded by `timeoutMs` (the call's, else the client's) over the whole answer, body included. */
  const call = async (route: AnyRoute, opts: Opts) => {
    const idle = route.upload ? options.uploadIdleTimeoutMs : undefined;
    const ms = opts.timeoutMs ?? (idle ? undefined : options.timeoutMs);
    const limit = ms ?? idle;
    if (!limit) return callOnce(route, opts);
    const ac = new AbortController();
    let timedOut = false;
    const outer = opts.signal;
    const stop = () => ac.abort(outer?.reason);
    if (outer?.aborted) stop();
    outer?.addEventListener("abort", stop, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => { timedOut = true; ac.abort(); }, limit); };
    arm();
    try {
      return await callOnce(route, { ...opts, signal: ac.signal, ...(!ms && { progress: arm }) });
    } catch (e) {
      if (timedOut && !outer?.aborted) throw new NomadTimeoutError(new URL(base).origin, limit, !ms);
      throw e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", stop);
    }
  };

  const callOnce = async (route: AnyRoute, opts: Opts) => {
    const validate: boolean = opts.validate ?? options.validate ?? true;
    const { res, requestId } = await send(route, opts, "application/json");
    const text = await res.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch {
      throw new NomadUnexpectedResponseError("The server answered with something that is not JSON", res.status, excerpt(text), requestId);
    }
    return check(route, opts.dryRun ? dryRunPlanSchema : route.response, json, requestId, validate);
  };

  /**
   * Events until the `end` event. Ends quietly, at any stage, when the caller's signal aborts. Anything else that stops it before
   * `end` is an error (`NomadStreamClosedError`, a `NomadNetworkError`): the connection closed, nothing (not even a heartbeat)
   * arrived for `streamIdleTimeoutMs`, or the server withdrew access on purpose. A consumer therefore cannot take a cut-off for a finish.
   */
  async function* stream(route: AnyRoute, opts: Opts) {
    const validate: boolean = opts.validate ?? options.validate ?? true;
    const idleMs = options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_MS;
    const origin = new URL(base).origin;
    const outer = opts.signal;
    if (outer?.aborted) return;
    const ac = new AbortController();
    const stop = () => ac.abort(outer?.reason);
    outer?.addEventListener("abort", stop, { once: true });
    let silent = false;
    let revoked = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (idleMs) timer = setTimeout(() => { silent = true; ac.abort(); }, idleMs);
    };
    arm();
    try {
      const { res, requestId } = await send(route, { ...opts, signal: ac.signal }, "text/event-stream");
      if (!res.body) throw new NomadUnexpectedResponseError("The server answered a stream route with no body", res.status, "", requestId);
      const events = route.stream?.events as Record<string, z.ZodType> | undefined;
      for await (const msg of parseSse(res.body, { onChunk: arm, onComment: (text) => { if (text === "access revoked") revoked = true; } })) {
        if (!events || !Object.hasOwn(events, msg.event)) continue; // an event this contract does not name: ignore it, as the SSE spec says to
        let data: unknown;
        try { data = JSON.parse(msg.data); } catch {
          throw new NomadUnexpectedResponseError(`The server sent a "${msg.event}" event that is not JSON`, res.status, excerpt(msg.data), requestId);
        }
        const event = { event: msg.event, data: check(route, events[msg.event]!, data, requestId, validate) };
        clearTimeout(timer); // while the consumer works on the event, that is not the server's silence
        yield event;
        if (msg.event === "end") return;
        arm();
      }
      throw new NomadStreamClosedError(origin, revoked ? "access_revoked" : "closed");
    } catch (e) {
      if (outer?.aborted) return; // the caller asked to stop
      if (silent) throw new NomadStreamClosedError(origin, "silent", idleMs);
      if (!(e instanceof NomadError)) throw new NomadStreamClosedError(origin, "closed", undefined, e); // the body failed to read: the connection broke
      throw e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", stop);
      ac.abort(); // release the connection when the consumer stops early
    }
  }

  return Object.fromEntries(
    routeList.map((route) => [
      route.operationId,
      (opts: Opts = {}) => (route.stream ? stream(route, opts) : call(route, opts)),
    ]),
  ) as unknown as Client;
}
