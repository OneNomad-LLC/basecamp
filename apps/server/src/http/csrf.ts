import type { FastifyRequest } from "fastify";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import type { Config } from "./deps.ts";
import { bearerToken } from "./principal.ts";

// Cross-site request protection. The one mechanism: a request that changes state (any method but GET)
// and carries the session cookie must say where it came from, and that place must be this server's own
// public origin. We read `Origin`, and fall back to `Referer` when `Origin` is missing. A request with
// neither is refused. Requests with a bearer token are exempt: a web page on another site cannot attach
// an Authorization header without a CORS preflight, which this server never approves.
// The dashboard and setup pages need do nothing but be served from the public base URL: browsers
// send `Origin` on every fetch and form POST by themselves. Curl and tests must send `Origin: <public base URL>`.

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

const originOf = (value: string | undefined): string | null => {
  if (!value) return null;
  try { return new URL(value).origin; } catch { return null; }
};

export function assertSameOrigin(request: FastifyRequest, config: Config): void {
  if (safeMethods.has(request.method)) return;
  if (bearerToken(request) || !request.cookies[config.cookie.name]) return;
  const claimed = request.headers.origin !== undefined ? originOf(request.headers.origin) : originOf(request.headers.referer);
  if (claimed !== null && claimed === originOf(config.publicBaseUrl)) return;
  throw new ApiException(apiError("forbidden", { reason: "cross_site" }, {
    message: "This request did not come from this server's own pages, so it was refused.",
    hint: `Make the request from the dashboard at ${new URL(config.publicBaseUrl).origin}, or use a token in the Authorization header.`,
  }));
}
