import { createHmac } from "node:crypto";
import { isWildcard } from "@onenomad/schema/entities/domain";
import { apiError, ApiException } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";

// Caddy's admin API can change what the whole server serves, and it has no login. It must only be
// reachable from this machine (127.0.0.1 or a private Docker network), never on a public interface.
export const defaultAdminUrl = (): string => process.env[`${brand.envPrefix}CADDY_ADMIN_URL`] ?? "http://127.0.0.1:2019";

/** A call that takes longer than this is given up on: a hung Caddy must not stall a switch that holds the environment's row lock. */
export const ADMIN_TIMEOUT_MS = 10_000;
export type CaddyOptions = { adminUrl?: string; timeoutMs?: number };
/**
 * Skew protection (task 5.3): the version before the current one, still running. Requests that carry its id (`x-deployment-id` header,
 * then `dpl` query) go to it; so does an unlabelled `/_next/static/*` request the current version answers 404.
 * `skewId` is the id the build stamped on its assets (Next.js's deployment id), `deploymentId` is the deployment row.
 */
export type PreviousVersion = { upstream: string; deploymentId: string; skewId: string };
/**
 * A rolling release (task 10.5): the version being replaced, still running. `percent` of the visitors (1 to 99) go to the route's own upstream (the new version) and the rest to
 * this one; each visitor stays on the version it first got, by the `ROLLOUT_COOKIE` cookie. Never set together with `previous` (skew protection waits until the release is over).
 */
export type RolloutSplit = { upstream: string; deploymentId: string; percent: number };
/** The cookie that keeps a visitor on one version while a release runs. */
export const ROLLOUT_COOKIE = "nd_release";
/** The key the access log carries for a request answered during a release: the upstream that answered, `nd-<deployment id>:<port>` (see `versionOf` in metrics/parse.ts). */
export const ACCESS_LOG_VERSION_KEY = "nd_upstream";
/**
 * `server`: the route sends `/_basecamp/*` to the server instead of the app (task 10.1: that folder is reserved on every address; the server answers 404 for a feature that is off).
 * It is on whenever the server knows its own address (CAMP_SERVER_DIAL), so a route read back from Caddy says whether it is.
 * `gate`: the app has an edge policy (protection, firewall), so Caddy asks the server's gate about each request before serving it (see `gateHandler`).
 */
export type Route = { hostname: string; upstream: string; deploymentId: string; previous?: PreviousVersion; rollout?: RolloutSplit; server?: boolean; gate?: boolean; redirect?: Redirect };
/**
 * A custom domain that redirects (task 11.1): Caddy answers it itself, to the same path and query on another name, and the app is never reached (so no gate, no server paths, no deployment:
 * its `upstream` and `deploymentId` are empty). The scheme is the request's own, so a name answered over plain http while its certificate is pending sends the visitor to http too.
 */
export type Redirect = { to: string; status: number };

const SERVER_PATH = "/config/apps/http/servers/nd";
const ID_PREFIX = "nd-route-";
// A customer's own domain for an app is a route of its own kind: the app-route repairs (reap, repoint) never see it, and it is
// never mistaken for an automatic address. Both kinds sit in the same list and have the same shape.
const DOMAIN_ID_PREFIX = "nd-domain-";
const routeId = (hostname: string, prefix = ID_PREFIX): string => `${prefix}${hostname}`;

type Proxy = { handler: "reverse_proxy"; upstreams: { dial: string }[]; handle_response?: unknown[]; headers?: unknown; rewrite?: unknown; load_balancing?: unknown };
// The vars handler carries the deployment ID: Caddy rejects unknown fields on a route, but vars takes any key.
type Vars = { handler: "vars"; nd_deployment: string; nd_previous?: PreviousVersion; nd_rollout?: RolloutSplit; nd_server?: true; nd_gate?: true; nd_redirect?: Redirect };
type SkewSubroute = { handler: "subroute"; routes: { match?: unknown[]; handle: ([Proxy] | [unknown, Proxy]); terminal?: true }[] };
/** What serves the app: its upstream, or (with a previous version still running) the skew-protection routes in front of it, or (during a rolling release) the split between the two versions. */
type AppHandler = Proxy | SkewSubroute;
type RouteBase = { "@id": string; match: [{ host: [string] }]; terminal: true };
type PlainRoute = RouteBase & { handle: [Vars, AppHandler] };
/** The server answers its own paths on the app's address, and the app's handler (behind the gate, when the app has a policy) is the second branch. */
type ServerRoute = RouteBase & {
  handle: [Vars & { nd_server: true }, { handler: "subroute"; routes: [{ match: [{ path: [string] }]; handle: [Proxy]; terminal: true }, { handle: [Proxy, typeof stripProbe, AppHandler] | [AppHandler]; terminal: true }] }];
};
type RedirectRoute = RouteBase & { handle: [Vars & { nd_redirect: Redirect }, { handler: "static_response"; status_code: number; headers: { Location: [string] } }] };
type CaddyRoute = PlainRoute | ServerRoute | RedirectRoute;
const isRedirectRoute = (c: CaddyRoute): c is RedirectRoute => c.handle[0].nd_redirect !== undefined;
const isServerRoute = (c: CaddyRoute): c is ServerRoute => c.handle[0].nd_server === true;

const proxy = (dial: string, extra: Partial<Proxy> = {}): Proxy => ({ handler: "reverse_proxy", upstreams: [{ dial }], ...extra });

/** Reserved on every app address: Caddy sends it to the server (Speed Insights' script and intake, and what the edge policies serve: sign-in and password pages, the challenge). */
export const RESERVED_PATH = "/_basecamp/*";
/** Where Caddy reaches the server (CAMP_SERVER_DIAL, set by the installer: the server's address on the admin network). Unset: no route can go to the server, and no app can be gated. */
export const serverDial = (): string | undefined => process.env[`${brand.envPrefix}SERVER_DIAL`] || undefined;

/** The path on the server Caddy asks about a request. It is only answered for a request that carries the secret below. */
export const GATE_PATH = "/_basecamp/gate";
/** Where Caddy's on-demand TLS asks whether a name may have a certificate (a wildcard domain's names, see domains/ask.ts); the secret is in its query, set by `askEndpoint`. */
export const ASK_PATH = "/_basecamp/ask";
/** The address Caddy asks, on the server's own dial address: `undefined` when the server does not know it (then no name gets a certificate on demand). */
export const askEndpoint = (secret: string): string | undefined => { const dial = serverDial(); return dial ? `http://${dial}${ASK_PATH}?key=${secret}` : undefined; };
/** Request headers Caddy sets on that question (it sets them, so a visitor's own copies never reach the server). */
export const GATE_HEADERS = { secret: "x-basecamp-gate", clientIp: "x-basecamp-client-ip", host: "x-forwarded-host", method: "x-forwarded-method", uri: "x-forwarded-uri", scheme: "x-forwarded-proto" } as const;
let gateSecret: string | undefined;
/** Set once at start (main.ts): what the server will accept as proof the question came from its own Caddy. Unset: no route is gated, and the caller must not rely on one. */
export const setGateSecret = (secret: string | undefined): void => { gateSecret = secret; };
/** Whether a route made now can be gated. */
export const gateAvailable = (): boolean => serverDial() !== undefined && gateSecret !== undefined;

/**
 * Caddy's `forward_auth`, spelt out: a GET of GATE_PATH to the server with the request's address (the connection's, not a header), host, method, URI and scheme, and the
 * visitor's own headers (cookies, user agent). A 2xx answer lets the request go on to the app; anything else (403, 429, a redirect, a page) goes to the visitor as it is,
 * with its body. A gate that cannot answer (down, or crashing) gives the visitor a 502 or 500, never the app: it fails closed.
 */
const gateHandler = (dial: string, secret: string): Proxy => proxy(dial, {
  rewrite: { method: "GET", uri: GATE_PATH },
  headers: {
    request: {
      set: {
        [GATE_HEADERS.secret]: [secret],
        [GATE_HEADERS.clientIp]: ["{http.request.remote.host}"],
        [GATE_HEADERS.host]: ["{http.request.host}"],
        [GATE_HEADERS.method]: ["{http.request.method}"],
        [GATE_HEADERS.uri]: ["{http.request.uri}"],
        [GATE_HEADERS.scheme]: ["{http.request.scheme}"],
      },
    },
  },
  handle_response: [{ match: { status_code: [2] }, routes: [] }],
});

/** The header the deploy's own probe carries to pass a gated route (see openProbe in gate/index.ts). */
export const PROBE_HEADER = "x-basecamp-probe";
/** After the gate has seen it: the app is never given the probe's token. */
const stripProbe = { handler: "headers", request: { delete: [PROBE_HEADER] } } as const;

/** The route as Caddy has it: the app's own (`appRoute`), with the server's paths in front of it, and the gate in front of the app when the app has a policy. */
const withServer = (r: Route, prefix: string): CaddyRoute => {
  if (r.redirect) return redirectRoute(r, r.redirect, prefix);
  const dial = serverDial();
  const c = appRoute(r, prefix);
  if (!dial) return c;
  const gate = r.gate && gateSecret ? gateHandler(dial, gateSecret) : undefined;
  const behind: [Proxy, typeof stripProbe, AppHandler] | [AppHandler] = gate ? [gate, stripProbe, c.handle[1]] : [c.handle[1]];
  // The reserved folder is never gated: it is where the sign-in and challenge pages the gate sends visitors to are served from.
  return { ...c, handle: [{ ...c.handle[0], nd_server: true, ...(gate ? { nd_gate: true as const } : {}) }, { handler: "subroute", routes: [{ match: [{ path: [RESERVED_PATH] }], handle: [proxy(dial)], terminal: true }, { handle: behind, terminal: true }] }] };
};

/**
 * What the sticky cookie holds for a version: a keyed hash of its deployment id (the gate secret is the key, derived from the server's own key, so it survives a restart).
 * A visitor cannot make up a cookie for a version, and a cookie left by an earlier release names a deployment that is not in this one, so it pins nothing.
 */
export const rolloutToken = (deploymentId: string): string => createHmac("sha256", gateSecret ?? "nd-rollout").update(deploymentId).digest("hex").slice(0, 24);

/** The first two hex digits of a request's uuid (256 buckets, uniform: Caddy's uuid is random) as a pattern that matches the lowest `percent` of them. */
const bucketPattern = (percent: number): string => {
  const t = Math.min(255, Math.max(1, Math.round((percent * 256) / 100)));
  const below = (n: number) => `[0-${n <= 10 ? n - 1 : `9a-${String.fromCharCode(87 + n - 1)}`}]`; // the hex digits under n
  const [hi, lo] = [t >> 4, t & 15];
  return `^(?:${[...(hi > 0 ? [`${below(hi)}[0-9a-f]`] : []), ...(lo > 0 ? [`${hi.toString(16)}${below(lo)}`] : [])].join("|")})`;
};

/**
 * The two versions of a rolling release (task 10.5). A visitor with the cookie of one of them goes to that version. A new visitor is drawn per request, by the weights,
 * from the request's own random uuid (so nothing is counted in Caddy, and a config reload cannot restart a rotation), and gets that version's cookie.
 * The log line of the request names the upstream that answered. The current version's route is the first one (fromCaddy reads it back from there).
 */
const rolloutHandler = (r: Route, split: RolloutSplit): SkewSubroute => {
  const version = (upstream: string, deploymentId: string, matchOn: unknown, setCookie: boolean) => ({
    ...(matchOn ? { match: [matchOn] } : {}),
    handle: [
      { handler: "log_append", key: ACCESS_LOG_VERSION_KEY, value: "{http.reverse_proxy.upstream.hostport}" },
      proxy(upstream, setCookie ? { headers: { response: { add: { "Set-Cookie": [`${ROLLOUT_COOKIE}=${rolloutToken(deploymentId)}; Path=/; HttpOnly; SameSite=Lax`] } } } } : {}),
    ] as [unknown, Proxy],
    terminal: true as const,
  });
  const holds = (deploymentId: string) => ({ header_regexp: { Cookie: { pattern: `(?:^|;\\s*)${ROLLOUT_COOKIE}=${rolloutToken(deploymentId)}(?:;|$)` } } });
  return {
    handler: "subroute",
    routes: [
      version(r.upstream, r.deploymentId, holds(r.deploymentId), false),
      version(split.upstream, split.deploymentId, holds(split.deploymentId), false),
      version(r.upstream, r.deploymentId, { vars_regexp: { "{http.request.uuid}": { pattern: bucketPattern(split.percent) } } }, true),
      version(split.upstream, split.deploymentId, null, true),
    ],
  };
};

const redirectRoute = (r: Route, redirect: Redirect, prefix: string): RedirectRoute => ({
  "@id": routeId(r.hostname, prefix), match: [{ host: [r.hostname] }], terminal: true,
  handle: [{ handler: "vars", nd_deployment: "", nd_redirect: redirect }, { handler: "static_response", status_code: redirect.status, headers: { Location: [`{http.request.scheme}://${redirect.to}{http.request.uri}`] } }],
});

const appRoute = (r: Route, prefix: string): PlainRoute => {
  const base: RouteBase = { "@id": routeId(r.hostname, prefix), match: [{ host: [r.hostname] }], terminal: true };
  const vars = { handler: "vars", nd_deployment: r.deploymentId } as const;
  if (r.rollout) return { ...base, handle: [{ ...vars, nd_rollout: r.rollout }, rolloutHandler(r, r.rollout)] };
  if (!r.previous) return { ...base, handle: [vars, proxy(r.upstream)] };
  const { skewId, upstream: old } = r.previous;
  return {
    ...base,
    handle: [{ ...vars, nd_previous: r.previous }, {
      handler: "subroute",
      routes: [
        // The id in the header (RSC navigations, server actions), then in the query (scripts, images). Anything else goes to the current version.
        { match: [{ header: { "X-Deployment-Id": [skewId] } }], handle: [proxy(old)], terminal: true },
        { match: [{ query: { dpl: [skewId] } }], handle: [proxy(old)], terminal: true },
        // A content-hashed asset with no label that the current version does not have may belong to a tab still on the previous one.
        { match: [{ path: ["/_next/static/*"] }], terminal: true, handle: [proxy(r.upstream, { handle_response: [{ match: { status_code: [404] }, routes: [{ handle: [proxy(old)] }] }] })] },
        { handle: [proxy(r.upstream)], terminal: true },
      ],
    }],
  };
};

const fromCaddy = (c: CaddyRoute): Route => {
  if (isRedirectRoute(c)) return { hostname: c.match[0].host[0], upstream: "", deploymentId: "", redirect: c.handle[0].nd_redirect };
  const server = isServerRoute(c);
  // With the server's paths on, the app's own handler is the last of the second branch of the wrapping subroute (withServer).
  const main = isServerRoute(c) ? c.handle[1].routes[1].handle.at(-1) as AppHandler : c.handle[1];
  // The current version's route is the last of a skew-protection subroute and the first of a rolling release's.
  const last = main.handler === "subroute" ? (main.routes[c.handle[0].nd_rollout ? 0 : main.routes.length - 1]!.handle as unknown[]).find((h) => (h as Proxy).handler === "reverse_proxy") as Proxy : main;
  const upstream = last.upstreams[0]!.dial;
  const { nd_previous: previous, nd_rollout: rollout } = c.handle[0];
  return { hostname: c.match[0].host[0], upstream, deploymentId: c.handle[0].nd_deployment, ...(previous ? { previous } : {}), ...(rollout ? { rollout } : {}), ...(server ? { server } : {}), ...(c.handle[0].nd_gate ? { gate: true } : {}) };
};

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

// Caddy's config is one document, and most writes here read it first (a list to find a position, the policies to rewrite one entry). Two of them at once (the checker's workers,
// a deploy) could each read the old state and the second write undo the first, so every write goes through this one in-process queue. A function in it never calls another one.
let queue: Promise<unknown> = Promise.resolve();
export function serialised<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job, job);
  queue = run.catch(() => undefined);
  return run;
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
  for (let tries = 1; ; tries++) {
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
      break;
    } catch (e) {
      const timedOut = e instanceof Error && e.name === "TimeoutError";
      // A read that lands while the admin server restarts is tried again. A write is not: it may have been applied before the connection dropped.
      if (method === "GET" && !timedOut && tries < 3) { await new Promise((r) => setTimeout(r, 200)); continue; }
      throw failure(what, e instanceof Error ? (timedOut ? "Caddy did not answer in time." : e.message) : String(e));
    }
  }
  if (!res.ok && !okStatuses.includes(res.status)) throw failure(what, `Caddy answered ${res.status} ${text.trim()}`);
  return { status: res.status, json: res.ok && text ? JSON.parse(text) : null };
}

/**
 * HTTPS. Domain mode: the server is reached at `domain` over HTTPS and so is each app (one label below it), each with its own
 * certificate. IP mode with HTTPS (`ip`): the server is reached at its own address with Let's Encrypt's short-lived certificate for
 * it, and each app at its sslip.io name with an ordinary certificate, while plain http keeps answering on every name but the address.
 */
export interface TlsMode {
  domain?: string;
  ip?: string;
  /** `acme` is Let's Encrypt; `acme-staging` its rehearsal directory; `internal` Caddy's own authority (tests, trials without DNS). */
  issuer: "acme" | "acme-staging" | "internal";
  email?: string | null;
  /** Where Caddy asks whether a name under a wildcard domain may have a certificate (`askEndpoint`). Unset: wildcard names get none. */
  ask?: string | undefined;
}

const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
const LETS_ENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";

const issuer = (tls: TlsMode, profile?: string) => tls.issuer === "internal" ? { module: "internal" } : {
  module: "acme", ca: tls.issuer === "acme" ? LETS_ENCRYPT : LETS_ENCRYPT_STAGING, ...(profile ? { profile } : {}), ...(tls.email ? { email: tls.email } : {}),
};

// One policy for every name, with the issuer named, so Caddy never falls back to its default pair (Let's Encrypt and ZeroSSL).
// The server's own address has a policy first: Let's Encrypt only issues a certificate for an address under its short-lived profile.
// The names under a wildcard domain get theirs when first visited (on-demand TLS), which Caddy first asks the server about (`permission`); `wildcards` are the domains (`*.example.com`) that have a policy for it.
const tlsApp = (tls: TlsMode, wildcards: string[] = []) => ({
  automation: {
    ...(tls.ask ? { on_demand: { permission: { module: "http", endpoint: tls.ask } } } : {}),
    policies: [
      ...(tls.ip ? [{ subjects: [tls.ip], issuers: [issuer(tls, "shortlived")] }] : []),
      ...(tls.ask && wildcards.length ? [{ subjects: wildcards, on_demand: true, issuers: [issuer(tls)] }] : []),
      { issuers: [issuer(tls)] },
    ],
  },
});

type Policy = { subjects?: string[]; on_demand?: boolean; issuers?: unknown[] };
const POLICIES = "/config/apps/tls/automation/policies";

/**
 * Gives the wildcard domains (`*.example.com`) a certificate policy that obtains certificates on demand, with the issuer of the default policy; no other name is on demand. Only when Caddy
 * was set up with an ask endpoint (`TlsMode.ask`): Caddy refuses on-demand policies without one. Without TLS, or without the endpoint, nothing is changed. Writes only what differs.
 */
export const setWildcardCertificates = (names: string[], opts: CaddyOptions = {}): Promise<void> => serialised(() => wildcardCertificates(names, opts));
async function wildcardCertificates(names: string[], opts: CaddyOptions): Promise<void> {
  const what = "set up certificates for wildcard domains";
  const { json: onDemand } = await call(what, "GET", "/config/apps/tls/automation/on_demand", opts, undefined, [400, 404]);
  if (!onDemand) return;
  const { json } = await call(what, "GET", POLICIES, opts, undefined, [400, 404]);
  if (!Array.isArray(json)) return;
  const policies = (json as Policy[]).filter((p) => !p.on_demand);
  const fallback = policies.at(-1);
  if (!fallback?.issuers) return;
  await setKey(what, POLICIES, names.length ? [...policies.slice(0, -1), { subjects: [...names].sort(), on_demand: true, issuers: fallback.issuers }, fallback] : policies, opts);
}

const REDIRECT_ID = "nd-http-redirect";

async function dropKey(what: string, path: string, opts: CaddyOptions): Promise<void> {
  if ((await call(what, "GET", path, opts, undefined, [400, 404])).json !== null) await call(what, "DELETE", path, opts);
}

// Caddy hands its config back with the keys in its own order, so two values are the same when they are the same with their keys sorted.
const canonical = (v: unknown): string => JSON.stringify(v, (_, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

// Writes a value only when it differs: every write is a config reload.
async function setKey(what: string, path: string, value: unknown, opts: CaddyOptions): Promise<void> {
  const { json } = await call(what, "GET", path, opts, undefined, [400, 404]);
  if (json !== null && canonical(json) === canonical(value)) return;
  // PUT adds the key if it is missing, PATCH replaces it if it is there.
  const set = await call(what, "PUT", path, opts, value, [409]);
  if (set.status === 409) await call(what, "PATCH", path, opts, value);
}

// Puts Caddy into the known starting state, from the settings, every time the server starts.
//   IP mode (tls null):  one HTTP server on port 80, automatic HTTPS off, no certificates.
//   IP mode with HTTPS: one server on ports 80 and 443. Caddy gets a certificate for every host name in a route (the address, and
//                       each app's sslip.io name) but redirects nothing by itself: an app answers on http while its certificate is
//                       pending, and the address redirects once it has one (setIpRedirect). Clients send no server name to an
//                       address, and behind Docker's port publishing Caddy cannot tell which address was dialled, so the
//                       connection policy names the address as the default (spike 2.1).
//   Domain mode:        one server on port 443 with automatic HTTPS on. Caddy then gets a certificate for every host name in
//                       a route (the dashboard's and one per app), and itself serves port 80: a redirect to HTTPS for those
//                       names and the certificate authority's challenge, nothing else. Certificates and the account are
//                       kept in Caddy's data volume, so a restart of Caddy or of the server loses none.
// Routes that fit the mode are left alone. In domain mode a route for a name outside the domain (one an IP-mode install
// left) is removed first: a name that is not ours must never be handed to a certificate authority. A custom domain's route is kept:
// it is outside the domain by design, and only exists once the name was checked to point at this server.
export const ensureBaseConfig = (opts: CaddyOptions = {}, tls: TlsMode | null = null): Promise<void> => serialised(() => baseConfig(opts, tls));
async function baseConfig(opts: CaddyOptions, tls: TlsMode | null): Promise<void> {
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
    // The wildcard domains' policy is kept across a start (their routes are in place already); `setWildcardCertificates` puts it right after.
    const { json: had } = await call(what, "GET", POLICIES, opts, undefined, [400, 404]);
    const wildcards = Array.isArray(had) ? (had as Policy[]).flatMap((p) => (p.on_demand ? p.subjects ?? [] : [])) : [];
    await setKey(what, "/config/apps/tls", tlsApp(tls, wildcards), opts);
    const { domain } = tls;
    if (domain) {
      for (const r of await rawRoutes(opts)) {
        if (r["@id"] && !r["@id"].startsWith(DOMAIN_ID_PREFIX) && !r.match?.[0]?.host?.every((h) => h === domain || h.endsWith(`.${domain}`))) await call(what, "DELETE", `/id/${r["@id"]}`, opts, undefined, [404]);
      }
    }
    await setKey(what, `${SERVER_PATH}/listen`, tls.ip ? [":80", ":443"] : [":443"], opts);
    await setKey(what, `${SERVER_PATH}/automatic_https`, tls.ip ? { disable_redirects: true } : {}, opts);
    if (tls.ip) await setKey(what, `${SERVER_PATH}/tls_connection_policies`, [{ default_sni: tls.ip }], opts);
    else await dropKey(what, `${SERVER_PATH}/tls_connection_policies`, opts);
  } else {
    await setKey(what, `${SERVER_PATH}/automatic_https`, { disable: true }, opts);
    await setKey(what, `${SERVER_PATH}/listen`, [":80"], opts);
    // Only when there is one: an IP install that never had it must not depend on how Caddy answers a delete of nothing.
    await dropKey(what, `${SERVER_PATH}/tls_connection_policies`, opts);
    await dropKey(what, "/config/apps/tls", opts);
  }
  if (!tls?.ip) await call(what, "DELETE", `/id/${REDIRECT_ID}`, opts, undefined, [404]);
}

/**
 * The access log (task 9.1): one JSON line per finished request of an app (the server's own address is skipped), in `file` on Caddy's side, which Caddy rotates itself
 * (50 MB, three old files kept). The visitor's address, the headers and the query string are taken out by Caddy's own log encoder before the line is written, but the
 * path is kept as the visitor sent it (a secret or a personal detail in a path of an app is in the file until it rolls off: apps should not put either in paths), so the
 * file is readable by its owner and group only (0640: Caddy and the server both run as root in their containers). `null` turns it off. Writes only what differs, like the rest of the base configuration.
 */
export const ACCESS_LOG_IN_CADDY = "/config/access.log";
export const ensureAccessLog = (opts: CaddyOptions, log: { file: string; skipHosts: string[] } | null): Promise<void> => serialised(() => accessLog(opts, log));
async function accessLog(opts: CaddyOptions, log: { file: string; skipHosts: string[] } | null): Promise<void> {
  const what = "set up the access log";
  const path = `${SERVER_PATH}/logs`;
  if (!log) {
    await dropKey(what, path, opts);
    return dropKey(what, "/config/logging/logs/access", opts);
  }
  const drop = { filter: "delete" };
  await setKey(what, "/config/logging", {
    logs: {
      access: {
        include: ["http.log.access.access"],
        writer: { output: "file", filename: log.file, mode: "0640", roll: true, roll_size_mb: 50, roll_keep: 3, roll_keep_days: 2 },
        encoder: {
          format: "filter", wrap: { format: "json" },
          fields: {
            "request>remote_ip": drop, "request>remote_port": drop, "request>client_ip": drop, "request>headers": drop, "request>tls": drop, "resp_headers": drop, user_id: drop,
            "request>uri": { filter: "regexp", regexp: String.raw`[?#].*$`, value: "" },
          },
        },
      },
    },
  }, opts);
  await setKey(what, path, { default_logger_name: "access", skip_hosts: log.skipHosts }, opts);
}

/** IP mode with HTTPS: whether plain http on the server's own address goes to https (once the address has its certificate, and not before). */
export const setIpRedirect = (ip: string, on: boolean, opts: CaddyOptions = {}): Promise<void> => serialised(() => ipRedirect(ip, on, opts));
async function ipRedirect(ip: string, on: boolean, opts: CaddyOptions): Promise<void> {
  const what = "set the redirect to https";
  const there = (await call(what, "GET", `/id/${REDIRECT_ID}`, opts, undefined, [404])).status !== 404;
  if (on === there) return;
  if (!on) return void (await call(what, "DELETE", `/id/${REDIRECT_ID}`, opts, undefined, [404]));
  // First in the list: the route to the dashboard matches the same host.
  await call(what, "PUT", `${SERVER_PATH}/routes/0`, opts, {
    "@id": REDIRECT_ID, match: [{ host: [ip], protocol: "http" }], terminal: true,
    handle: [{ handler: "static_response", status_code: 308, headers: { Location: ["https://{http.request.host}{http.request.uri}"] } }],
  });
}

async function rawRoutes(opts: CaddyOptions): Promise<{ "@id"?: string; match?: { host?: string[] }[] }[]> {
  const { json } = await call("list routes", "GET", `${SERVER_PATH}/routes`, opts);
  return (json ?? []) as { "@id"?: string; match?: { host?: string[] }[] }[];
}

// Creates the route, or swaps it in place. The swap is one PATCH of one object, which Caddy applies
// as a single config reload: the hostname is never without a route, which is what makes a deploy
// or rollback switch invisible to visitors.
type Kind = typeof ID_PREFIX | typeof DOMAIN_ID_PREFIX;

const put = (prefix: Kind, route: Route, opts: CaddyOptions): Promise<void> => serialised(() => putNow(prefix, route, opts));
async function putNow(prefix: Kind, route: Route, opts: CaddyOptions): Promise<void> {
  const id = routeId(route.hostname, prefix);
  const existing = await call(`look up route ${route.hostname}`, "GET", `/id/${id}`, opts, undefined, [404]);
  if (existing.status === 404) {
    // Caddy takes the first route that matches. A wildcard's route (`*.example.com`) goes last, and any other before the first wildcard: an exact name always wins over the wildcard that covers it.
    const firstWildcard = isWildcard(route.hostname) ? -1 : (await rawRoutes(opts)).findIndex((r) => r.match?.[0]?.host?.some(isWildcard));
    if (firstWildcard < 0) await call(`add route ${route.hostname}`, "POST", `${SERVER_PATH}/routes`, opts, withServer(route, prefix));
    else await call(`add route ${route.hostname}`, "PUT", `${SERVER_PATH}/routes/${firstWildcard}`, opts, withServer(route, prefix));
  } else await call(`update route ${route.hostname}`, "PATCH", `/id/${id}`, opts, withServer(route, prefix));
}

const del = (prefix: Kind, hostname: string, opts: CaddyOptions): Promise<void> => serialised(() => delNow(prefix, hostname, opts));
async function delNow(prefix: Kind, hostname: string, opts: CaddyOptions): Promise<void> {
  await call(`remove route ${hostname}`, "DELETE", `/id/${routeId(hostname, prefix)}`, opts, undefined, [404]);
}

async function read(prefix: Kind, hostname: string, opts: CaddyOptions): Promise<Route | null> {
  const { status, json } = await call(`read route ${hostname}`, "GET", `/id/${routeId(hostname, prefix)}`, opts, undefined, [404]);
  return status === 404 ? null : fromCaddy(json as CaddyRoute);
}

async function all(prefix: Kind, opts: CaddyOptions): Promise<Route[]> {
  const { json } = await call("list routes", "GET", `${SERVER_PATH}/routes`, opts);
  return ((json ?? []) as CaddyRoute[]).filter((r) => r["@id"]?.startsWith(prefix)).map(fromCaddy);
}

export const setRoute = (route: Route, opts: CaddyOptions = {}): Promise<void> => put(ID_PREFIX, route, opts);
export const removeRoute = (hostname: string, opts: CaddyOptions = {}): Promise<void> => del(ID_PREFIX, hostname, opts);
export const getRoute = (hostname: string, opts: CaddyOptions = {}): Promise<Route | null> => read(ID_PREFIX, hostname, opts);
export const listRoutes = (opts: CaddyOptions = {}): Promise<Route[]> => all(ID_PREFIX, opts);

/** The same four for a custom domain's route (see DOMAIN_ID_PREFIX). */
export const setDomainRoute = (route: Route, opts: CaddyOptions = {}): Promise<void> => put(DOMAIN_ID_PREFIX, route, opts);
export const removeDomainRoute = (hostname: string, opts: CaddyOptions = {}): Promise<void> => del(DOMAIN_ID_PREFIX, hostname, opts);
export const getDomainRoute = (hostname: string, opts: CaddyOptions = {}): Promise<Route | null> => read(DOMAIN_ID_PREFIX, hostname, opts);
export const listDomainRoutes = (opts: CaddyOptions = {}): Promise<Route[]> => all(DOMAIN_ID_PREFIX, opts);

// The object storage (task 6.5): one route for the whole server, at `s3.<domain>` (domain mode) or `s3.<ip with dashes>.sslip.io` (IP mode), and so with a
// certificate of its own like any app name. Two things sit behind it:
//   /public/<bucket alias>/<key>   a public bucket's objects: rewritten to /<key> for Garage's web port, with the Host Garage serves that bucket's website
//                                  under (<alias>.web.garage.test). Garage answers 404 for a bucket that is not public.
//   everything else                the S3 API (Garage's S3 port) with the client's Host untouched: a signed URL's signature covers it, and Caddy's
//                                  reverse_proxy keeps it unless told otherwise (spike 6.1). Never add header_up Host here.
export type S3Route = { hostname: string; s3Upstream: string; webUpstream: string };
const S3_ID = "nd-s3";
const PUBLIC_PATH = "^/public/([a-z0-9][a-z0-9-]*)/(.+)$";

const s3ToCaddy = (r: S3Route) => ({
  "@id": S3_ID, match: [{ host: [r.hostname] }], terminal: true,
  handle: [{
    handler: "subroute",
    routes: [
      {
        match: [{ path_regexp: { name: "pub", pattern: PUBLIC_PATH } }], terminal: true,
        handle: [
          { handler: "rewrite", uri: "/{http.regexp.pub.2}" },
          proxy(r.webUpstream, { headers: { request: { set: { Host: ["{http.regexp.pub.1}.web.garage.test"] } } } } as Partial<Proxy>),
        ],
      },
      { handle: [proxy(r.s3Upstream)], terminal: true },
    ],
  }],
});

/** Adds the storage route, or replaces it in place when it differs (a changed address). */
export const setS3Route = (route: S3Route, opts: CaddyOptions = {}): Promise<void> => serialised(() => s3Route(route, opts));
async function s3Route(route: S3Route, opts: CaddyOptions): Promise<void> {
  const existing = await call("look up the storage route", "GET", `/id/${S3_ID}`, opts, undefined, [404]);
  const want = s3ToCaddy(route);
  if (existing.status === 404) await call("add the storage route", "POST", `${SERVER_PATH}/routes`, opts, want);
  else if (JSON.stringify(existing.json) !== JSON.stringify(want)) await call("update the storage route", "PATCH", `/id/${S3_ID}`, opts, want);
}

/** The hostname the storage route answers on, or null while there is none. */
export async function getS3Hostname(opts: CaddyOptions = {}): Promise<string | null> {
  const { status, json } = await call("read the storage route", "GET", `/id/${S3_ID}`, opts, undefined, [404]);
  return status === 404 ? null : (json as { match: [{ host: [string] }] }).match[0].host[0];
}

export const removeS3Route = (opts: CaddyOptions = {}): Promise<void> => call("remove the storage route", "DELETE", `/id/${S3_ID}`, opts, undefined, [404]).then(() => undefined);
