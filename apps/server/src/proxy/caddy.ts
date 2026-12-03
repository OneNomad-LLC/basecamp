import { apiError, ApiException } from "@nomad-deploy/schema/errors";
import { brand } from "@nomad-deploy/schema/brand";

// Caddy's admin API can change what the whole server serves, and it has no login. It must only be
// reachable from this machine (127.0.0.1 or a private Docker network), never on a public interface.
export const defaultAdminUrl = (): string => process.env[`${brand.envPrefix}CADDY_ADMIN_URL`] ?? "http://127.0.0.1:2019";

/** A call that takes longer than this is given up on: a hung Caddy must not stall a switch that holds the environment's row lock. */
export const ADMIN_TIMEOUT_MS = 10_000;
export type CaddyOptions = { adminUrl?: string; timeoutMs?: number };
export type Route = { hostname: string; upstream: string; deploymentId: string };

const SERVER_PATH = "/config/apps/http/servers/nd";
const ID_PREFIX = "nd-route-";
const routeId = (hostname: string): string => `${ID_PREFIX}${hostname}`;

type CaddyRoute = {
  "@id": string;
  match: [{ host: [string] }];
  // The vars handler carries the deployment ID: Caddy rejects unknown fields on a route, but vars takes any key.
  handle: [{ handler: "vars"; nd_deployment: string }, { handler: "reverse_proxy"; upstreams: [{ dial: string }] }];
  terminal: true;
};

const toCaddy = (r: Route): CaddyRoute => ({
  "@id": routeId(r.hostname),
  match: [{ host: [r.hostname] }],
  handle: [
    { handler: "vars", nd_deployment: r.deploymentId },
    { handler: "reverse_proxy", upstreams: [{ dial: r.upstream }] },
  ],
  terminal: true,
});

const fromCaddy = (c: CaddyRoute): Route => ({
  hostname: c.match[0].host[0],
  upstream: c.handle[1].upstreams[0].dial,
  deploymentId: c.handle[0].nd_deployment,
});

function failure(what: string, cause: string): ApiException {
  return new ApiException(
    apiError(
      "internal",
      { cause },
      {
        message: `The proxy could not ${what}: ${cause}`,
        hint: `Check that Caddy is running and that its admin API is reachable at the configured address (${brand.envPrefix}CADDY_ADMIN_URL), then try again.`,
      },
    ),
  );
}

async function call(
  what: string,
  method: string,
  path: string,
  opts: CaddyOptions,
  body?: unknown,
  okStatuses: number[] = [],
): Promise<{ status: number; json: unknown }> {
  const base = opts.adminUrl ?? defaultAdminUrl();
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? ADMIN_TIMEOUT_MS), // also ends a body that stops arriving
      method,
      // Caddy refuses requests that carry no Origin, which is how Node's fetch sends them.
      // "close": Caddy restarts its admin server on every config change and drops idle keep-alive
      // connections, so a pooled connection fails with "other side closed" when the next call is quick.
      headers: { origin: new URL(base).origin, connection: "close", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    text = await res.text();
  } catch (e) {
    throw failure(what, e instanceof Error ? (e.name === "TimeoutError" ? "Caddy did not answer in time." : e.message) : String(e));
  }
  if (!res.ok && !okStatuses.includes(res.status)) throw failure(what, `Caddy answered ${res.status} ${text.trim()}`);
  return { status: res.status, json: res.ok && text ? JSON.parse(text) : null };
}

// Puts Caddy into the known starting state: one HTTP server on port 80 with automatic HTTPS off.
// Routes that already exist are left alone.
export async function ensureBaseConfig(opts: CaddyOptions = {}): Promise<void> {
  const what = "set up its base configuration";
  const server = { listen: [":80"], routes: [], automatic_https: { disable: true } };
  // Caddy only creates the last key of a path, so add the shallowest missing level, wrapped around the rest.
  const levels: [string, unknown][] = [
    ["/config/apps", { http: { servers: { nd: server } } }],
    ["/config/apps/http", { servers: { nd: server } }],
    ["/config/apps/http/servers", { nd: server }],
    [SERVER_PATH, server],
  ];
  for (const [path, value] of levels) {
    const { json } = await call(what, "GET", path, opts, undefined, [400, 404]);
    if (json === null) {
      await call(what, "PUT", path, opts, value);
      return;
    }
  }
  await call(what, "PATCH", `${SERVER_PATH}/listen`, opts, [":80"]);
  // PUT adds the key if it is missing, PATCH replaces it if it is there.
  const set = await call(what, "PUT", `${SERVER_PATH}/automatic_https`, opts, { disable: true }, [409]);
  if (set.status === 409) await call(what, "PATCH", `${SERVER_PATH}/automatic_https`, opts, { disable: true });
}

// Creates the route, or swaps it in place. The swap is one PATCH of one object, which Caddy applies
// as a single config reload: the hostname is never without a route, which is what makes a deploy
// or rollback switch invisible to visitors.
export async function setRoute(route: Route, opts: CaddyOptions = {}): Promise<void> {
  const id = routeId(route.hostname);
  const existing = await call(`look up route ${route.hostname}`, "GET", `/id/${id}`, opts, undefined, [404]);
  if (existing.status === 404) await call(`add route ${route.hostname}`, "POST", `${SERVER_PATH}/routes`, opts, toCaddy(route));
  else await call(`update route ${route.hostname}`, "PATCH", `/id/${id}`, opts, toCaddy(route));
}

export async function removeRoute(hostname: string, opts: CaddyOptions = {}): Promise<void> {
  await call(`remove route ${hostname}`, "DELETE", `/id/${routeId(hostname)}`, opts, undefined, [404]);
}

export async function getRoute(hostname: string, opts: CaddyOptions = {}): Promise<Route | null> {
  const { status, json } = await call(`read route ${hostname}`, "GET", `/id/${routeId(hostname)}`, opts, undefined, [404]);
  return status === 404 ? null : fromCaddy(json as CaddyRoute);
}

export async function listRoutes(opts: CaddyOptions = {}): Promise<Route[]> {
  const { json } = await call("list routes", "GET", `${SERVER_PATH}/routes`, opts);
  return ((json ?? []) as CaddyRoute[]).filter((r) => r["@id"]?.startsWith(ID_PREFIX)).map(fromCaddy);
}
