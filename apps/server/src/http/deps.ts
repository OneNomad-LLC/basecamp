import type { Db } from "../db/client.ts";
import type { DeployTuning } from "../deploy/deploy.job.ts";
import type { Resolver } from "../domains/dns.ts";
import type { GarageOps } from "../buckets/garage-ops.ts";
import type { Gate } from "../gate/gate.ts";
import type { Logger } from "../logger.ts";
import type { DrainManager } from "../drains/manager.ts";
import type { RolloutManager } from "../rollout/manager.ts";
import type { HostResolver } from "../metrics/scheduler.ts";

// Everything a handler needs, in one plain object. Nothing in the HTTP shell reads module-level state,
// so tests build as many servers as they like.

export interface Config {
  dataDir: string;
  /** The platform's own database address, which backups find the container of (task 6.4). Unset: the platform's database is not backed up, and says why. */
  databaseUrl?: string;
  /** Where people reach the server, e.g. `https://deploy.example.com`. Decides cookie `Secure` and the allowed Origin. */
  publicBaseUrl: string;
  caddyAdminUrl: string;
  /** Domain mode (an https public URL): the server's own domain, which apps sit one label below. Null or unset: IP mode, plain http. */
  appsDomain?: string | null;
  /** IP mode with HTTPS (an https public URL at an IPv4 address): the address and the apps' sslip.io names get certificates, and an app's address is https once its certificate is in. Unset or false: plain http. */
  ipTls?: boolean;
  /** Domain mode: this machine's IPv4 address (CAMP_SERVER_IP), recorded as the server's address at setup. */
  serverIp?: string | null;
  /** Domain mode: where Caddy's HTTPS listener is reached from here (CAMP_CADDY_HTTPS_URL), to check a new app address has its certificate before it goes live. */
  caddyHttpsUrl?: string | null;
  /** Domain mode: where certificates come from (CAMP_TLS_ISSUER). `acme` means the check also requires a chain a public root vouches for. */
  tlsIssuer?: "acme" | "acme-staging" | "internal";
  /** Where Caddy's HTTP listener is reached from here (CAMP_CADDY_HTTP_URL), to probe a route before it is committed. Unset or null: no probe. */
  caddyHttpUrl?: string | null;
  /** The Docker network app containers join (CAMP_APPS_NETWORK). Unset means `nomad-apps`. */
  appsNetwork?: string;
  /** The range each project's app network is carved from (CAMP_PROJECT_NETWORK_POOL). Unset: 10.201.0.0/16. */
  projectNetworkPool?: string;
  /** How far the installer set up the host (CAMP_HOST_LEVEL). Unset: 1, so apps stay on the shared apps network. */
  hostLevel?: number;
  /** The proxy's container name (CAMP_CADDY_CONTAINER), which joins every project network. Unset: `nomad-caddy`. */
  caddyContainer?: string;
  cookie: { name: string; secure: boolean };
  /** Largest single uploaded file. Enforced by the multipart parser. */
  maxUploadBytes: number;
  /** Whose X-Forwarded-For is believed (Fastify's trustProxy): false, true (anyone), or addresses and CIDR ranges (just Caddy). Decides what `ctx.ip` is. */
  trustProxy: boolean | string[];
  /** Milliseconds between SSE heartbeat comments. */
  sseHeartbeatMs: number;
  version: string;
  /** GitHub's web address (CAMP_GITHUB_WEB_URL) and API address (CAMP_GITHUB_API_URL). Unset: github.com and api.github.com. Tests point both at the fake GitHub. */
  githubWebUrl?: string;
  githubApiUrl?: string;
  /** Tests only: where each DNS provider's API is reached instead of its real address (task 12.1). Leave unset on a server. */
  dnsApiUrls?: Partial<Record<"digitalocean" | "porkbun" | "cloudflare", string>>;
  /** Tests only: names the object storage container and volumes (`nd-garage-<suffix>`), so a test runs its own Garage and never touches another. */
  garageSuffix?: string;
  /** The built dashboard's folder (CAMP_DASHBOARD_DIR). Unset, or a folder without index.html: the plain pages answer at / and /login. */
  dashboardDir?: string;
}

export type CheckResult = "ok" | "fail";

export interface Deps {
  db: Db;
  /** The 32-byte encryption key for secrets at rest. */
  key: Buffer;
  config: Config;
  clock: () => Date;
  /** Which app and environment a host name belongs to (from the routes in Caddy), for the Speed Insights intake (task 9.3). Unset: the intake answers 404. main.ts shares it with the request metrics. */
  resolveHost?: HostResolver;
  /** The country of an address, for Web Analytics (task 10.6); the same DB-IP lookup the edge gate uses. Unset: views have no country. main.ts sets it. */
  country?: (ip: string) => string | null;
  /** The edge gate Caddy asks about requests to apps with a policy (task 10.1). Unset: the gate endpoint answers 404 (no route is gated either). main.ts starts it. */
  gate?: Gate;
  /** Delivers log lines to the account's log drains (task 10.8); the drain routes ask it to read the rows again and to send a test line. main.ts sets it; tests may leave it out. */
  drains?: DrainManager;
  /** Moves the app's rolling releases (task 10.5): the routes for hold, resume, promote and abort ask it. main.ts sets it; tests that do not touch releases may leave it out. */
  rollouts?: RolloutManager;
  /** The server's logger, for background work (jobs). main.ts sets it once the HTTP server exists; tests may leave it out. */
  log?: Logger;
  /** Tests only: timings for deploys and rollbacks (a short grace period, quick health checks). Leave unset on a server. */
  deployTuning?: DeployTuning;
  /** Where a custom domain's DNS is read from. Unset: the machine's own resolver. Tests give their own answers. */
  resolver?: Resolver;
  /** Tests only: what the bucket routes and the bucket job talk to instead of a real Garage. Leave unset on a server. */
  garage?: () => Promise<GarageOps>;
  /** Extra health checks (for example the proxy). The database check is built in. Must not throw. */
  healthChecks?: Record<string, () => Promise<CheckResult>>;
}
