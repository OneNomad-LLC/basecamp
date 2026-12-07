import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "@onenomad/mcp/server";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { createClient } from "@onenomad/sdk/client";
import { verifyToken } from "../auth/tokens.ts";
import type { Deps } from "../http/deps.ts";
import { bearerToken } from "../http/principal.ts";
import { createRateLimiter } from "../http/ratelimit.ts";

// POST /mcp (task 3.5): the remote MCP endpoint, Streamable HTTP, stateless (spec 2026-07-28; 2025-era clients are served per request by the SDK).
//   - Auth: `Authorization: Bearer <token>`, the tokens the API takes. A session cookie is never read here. No or a bad token: 401 with
//     `WWW-Authenticate: Bearer realm="<product>"` (no OAuth metadata: tokens are static, spike 3.1) and the API's error body.
//   - GET and DELETE: 405 (no session, no server-pushed stream).
//   - The tools call the API as the caller: the SDK client's fetch is Fastify's `inject` on this same app, so the token, its scopes, the API's
//     own rate limits and its audit trail apply exactly as for a direct call, with no port and no network hop.
//   - Body size: Fastify's JSON limit, as for the API.

const MIN = 60_000;
// shortcut: per process, in memory like the API's limiter; the API calls a tool makes carry their own limits on top. Move with the API's if it ever runs as several processes.
const limits = { token: { max: 300, windowMs: MIN }, badAuthIp: { max: 30, windowMs: MIN } };

/** A `fetch` that answers from `app` itself. Only what the SDK client sends: a method, a URL, headers and a text or byte body. */
function injectFetch(app: FastifyInstance, remoteAddress: string): typeof fetch {
  return (async (input: URL | string | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = init.body;
    if (body !== undefined && body !== null && typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("the MCP endpoint's internal fetch sends only text or bytes");
    const res = await app.inject({
      method: (init.method ?? "GET") as "GET", url: url.pathname + url.search, remoteAddress,
      headers: Object.fromEntries(new Headers(init.headers)), ...(body == null ? {} : { payload: body }),
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) for (const one of Array.isArray(v) ? v : [String(v)]) headers.append(k, one);
    return new Response([204, 205, 304].includes(res.statusCode) ? null : res.rawPayload, { status: res.statusCode, headers });
  }) as typeof fetch;
}

export function registerMcp(app: FastifyInstance, deps: Deps): void {
  const limit = createRateLimiter(deps.clock);

  const unauthorized = (request: FastifyRequest, reply: FastifyReply): never => {
    limit({ key: `${request.ip}:mcp.bad_auth`, ...limits.badAuthIp });
    reply.header("www-authenticate", `Bearer realm="${brand.productName}"`);
    throw new ApiException(apiError("auth_required"));
  };

  app.post("/mcp", async (request, reply) => {
    const raw = bearerToken(request);
    const principal = raw ? await verifyToken(deps.db, raw) : null;
    if (!raw || !principal) return unauthorized(request, reply);
    limit({ key: `${principal.tokenId}:mcp`, ...limits.token });

    // One handler and one tool server per request: nothing is kept between requests, and the client is this caller's.
    const client = createClient({ baseUrl: deps.config.publicBaseUrl, token: raw, fetch: injectFetch(app, request.ip) });
    const handler = createMcpHandler(() => createMcpServer(client, { version: deps.config.version }));
    const abort = new AbortController();
    reply.raw.on("close", () => { abort.abort(); void handler.close(); });

    const headers = new Headers();
    for (const [k, v] of Object.entries(request.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    const web = new Request(new URL("/mcp", deps.config.publicBaseUrl), { method: "POST", headers, body: JSON.stringify(request.body ?? null), signal: abort.signal });
    const res = await handler.fetch(web);
    reply.code(res.status);
    res.headers.forEach((v, k) => { reply.header(k, v); });
    return reply.send(res.body ? Readable.fromWeb(res.body as never) : undefined);
  });

  for (const method of ["GET", "DELETE"] as const) {
    app.route({
      method, url: "/mcp",
      handler: async (_request, reply) => reply.code(405).header("allow", "POST").send({
        jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed. This MCP endpoint is stateless: POST JSON-RPC to it." },
      }),
    });
  }
}
