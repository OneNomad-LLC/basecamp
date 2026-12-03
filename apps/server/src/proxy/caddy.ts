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

/** Domain mode: the server is reached at `domain` over HTTPS and so is each app (one label below it), each with its own certificate. */
export interface TlsMode {
  domain: string;
  /** `acme` is Let's Encrypt; `acme-staging` its rehearsal directory; `internal` Caddy's own authority (tests, trials without DNS). */
  issuer: "acme" | "acme-staging" | "internal";
  email?: string | null;
}

const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

// One policy for every name, with the issuer named, so Caddy never falls back to its default pair (Let's Encrypt and ZeroSSL).
const tlsApp = (tls: TlsMode) => ({
  automation: {
    policies: [{
      issuers: [tls.issuer === "internal" ? { module: "internal" } : {
        module: "acme", ca: tls.issuer === "acme" ? LETS_ENCRYPT : LETS_ENCRYPT_STAGING, ...(tls.email ? { email: tls.email } : {}),
      }],
    }],
  },
});

// Writes a value only when it differs: every write is a config reload.
async function setKey(what: string, path: string, value: unknown, opts: CaddyOptions): Promise<void> {
  const { json } = await call(what, "GET", path, opts, undefined, [400, 404]);
  if (json !== null && JSON.stringify(json) === JSON.stringify(value)) return;
  // PUT adds the key if it is missing, PATCH replaces it if it is there.
  const set = await call(what, "PUT", path, opts, value, [409]);
  if (set.status === 409) await call(what, "PATCH", path, opts, value);
}

// Puts Caddy into the known starting state, from the settings, every time the server starts.
//   IP mode (tls null):  one HTTP server on port 80, automatic HTTPS off, no certificates.
//   Domain mode:        one server on port 443 with automatic HTTPS on. Caddy then gets a certificate for every host name in
//                       a route (the dashboard's and one per app), and itself serves port 80: a redirect to HTTPS for those
//                       names and the certificate authority's challenge, nothing else. Certificates and the account are
//                       kept in Caddy's data volume, so a restart of Caddy or of the server loses none.
// Routes that fit the mode are left alone. In domain mode a route for a name outside the domain (one an IP-mode install
// left) is removed first: a name that is not ours must never be handed to a certificate authority.
export async function ensureBaseConfig(opts: CaddyOptions = {}, tls: TlsMode | null = null): Promise<void> {
  const what = "set up its base configuration";
  const server = tls ? { listen: [":443"], routes: [] } : { listen: [":80"], routes: [], automatic_https: { disable: true } };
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
      break;
    }
  }
  if (tls) {
    await setKey(what, "/config/apps/tls", tlsApp(tls), opts);
    for (const r of await rawRoutes(opts)) {
      if (r["@id"] && !r.match?.[0]?.host?.every((h) => h === tls.domain || h.endsWith(`.${tls.domain}`))) await call(what, "DELETE", `/id/${r["@id"]}`, opts, undefined, [404]);
    }
    await setKey(what, `${SERVER_PATH}/listen`, [":443"], opts);
    await setKey(what, `${SERVER_PATH}/automatic_https`, {}, opts);
  } else {
    await setKey(what, `${SERVER_PATH}/automatic_https`, { disable: true }, opts);
    await setKey(what, `${SERVER_PATH}/listen`, [":80"], opts);
    // Only when there is one: an IP install that never had it must not depend on how Caddy answers a delete of nothing.
    if ((await call(what, "GET", "/config/apps/tls", opts, undefined, [400, 404])).json !== null) await call(what, "DELETE", "/config/apps/tls", opts);
  }
}

async function rawRoutes(opts: CaddyOptions): Promise<{ "@id"?: string; match?: { host?: string[] }[] }[]> {
  const { json } = await call("list routes", "GET", `${SERVER_PATH}/routes`, opts);
  return (json ?? []) as { "@id"?: string; match?: { host?: string[] }[] }[];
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
