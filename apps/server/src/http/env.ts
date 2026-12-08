import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { brand } from "@onenomad/schema/brand";
import { checkPool, DEFAULT_PROJECT_NETWORK_POOL } from "../docker/subnets.ts";

// Start-up settings, read from environment variables that begin with brand.envPrefix.
// Required: DATABASE_URL, DATA_DIR, PUBLIC_BASE_URL. Everything else has a default.

export const DEFAULT_APPS_NETWORK = "nomad-apps";

/** Where certificates come from in domain mode. `internal` is Caddy's own authority: for tests and for trying it without DNS. */
export const tlsIssuers = ["acme", "acme-staging", "internal"] as const;
export type TlsIssuer = (typeof tlsIssuers)[number];

export interface Settings {
  databaseUrl: string;
  dataDir: string;
  keyFile: string;
  host: string;
  port: number;
  publicBaseUrl: string;
  /**
   * Domain mode: the public URL is https://<domain>; the dashboard and the apps (one label below) are served under that domain
   * with certificates Caddy gets by itself. Null: IP mode, at an IPv4 address, apps under sslip.io.
   */
  appsDomain: string | null;
  /** IP mode with HTTPS: the public URL is https://<IPv4>. Caddy gets Let's Encrypt's short-lived certificate for the address, and an ordinary one for each sslip.io app name. */
  ipTls: boolean;
  /** This server's own IPv4 address (CAMP_SERVER_IP), recorded at setup. Domain mode only: in IP mode the address is the public URL's. */
  serverIp: string | null;
  tlsIssuer: TlsIssuer;
  /** Contact address given to the certificate authority (CAMP_ACME_EMAIL). Optional. */
  acmeEmail: string | null;
  caddyAdminUrl: string;
  /**
   * Where the server reaches Caddy's HTTP listener, to check through the proxy that a new version is reachable before
   * traffic is switched to it. Unset: the admin address's host on port 80, unless that host is this machine (Caddy's
   * ports are then published somewhere the server cannot know); null means no check through the proxy.
   */
  caddyHttpUrl: string | null;
  /** Domain mode: where Caddy's HTTPS listener is reached from here; the switch checks through it that a new app address has its certificate. Null: no check. */
  caddyHttpsUrl: string | null;
  /** The Docker network app containers join. Caddy must be attached to it too. */
  appsNetwork: string;
  /** The IPv4 range each project's own app network is carved from, in /24s (CAMP_PROJECT_NETWORK_POOL). */
  projectNetworkPool: string;
  /** How far the installer set up the host (CAMP_HOST_LEVEL); 1 when unset. See projects/host-level.ts. */
  hostLevel: number;
  /** The proxy's container name (CAMP_CADDY_CONTAINER): it joins every project network. */
  caddyContainer: string;
  /** Whose X-Forwarded-For is believed: true (anyone: only when nothing but the proxy can reach the server), false, or addresses and CIDR ranges. */
  trustProxy: boolean | string[];
  maxUploadBytes: number;
  logLevel: string;
  /**
   * Whether the server clears unused image layers on the Docker daemon when it starts (CAMP_PRUNE_IMAGE_LAYERS, default
   * true). Right on a server that has Docker to itself. Turn it off where other software or other servers share the
   * daemon (a developer machine, a CI runner): a layer it clears can be the one another build has just taken from the
   * cache, and that build then fails with "lease does not exist", "CreateDiff: NotFound" or "unable to find image".
   */
  pruneImageLayers: boolean;
  /** GitHub's web address (CAMP_GITHUB_WEB_URL, default https://github.com), for the app registration and install pages. */
  githubWebUrl: string;
  /** GitHub's API address (CAMP_GITHUB_API_URL, default https://api.github.com). */
  githubApiUrl: string;
  /** Tests only: where a DNS provider's API is reached instead of its real address (CAMP_DNS_API_URL_DIGITALOCEAN, _PORKBUN, _CLOUDFLARE). Unset on a server. */
  dnsApiUrls: Partial<Record<"digitalocean" | "porkbun" | "cloudflare", string>>;
  /**
   * Caddy's access log as the server sees it (CAMP_ACCESS_LOG_FILE): a file on a volume the server shares with Caddy, read for the request metrics (task 9.1).
   * Null when it is unset or the folder it should be in is not there (a compose file from before the metrics): then Caddy is not told to write it.
   */
  accessLogFile: string | null;
  /** The built dashboard (CAMP_DASHBOARD_DIR), served at /. Default: apps/dashboard/dist beside this package. When it has no index.html, the plain pages answer instead. */
  dashboardDir: string;
  /** The country database (CAMP_GEO_DB), baked into the image at /opt/geo (task 10.1). A missing file means no country is known, never an error. */
  geoDb: string;
}

export class SettingsError extends Error {}

/** In the installed stack the admin address is Caddy's own address (10.255.77.2), and Caddy listens on its port 80 there. */
export function caddyHttpUrlFor(adminUrl: string, scheme: "http" | "https" = "http"): string | null {
  const host = new URL(adminUrl).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" ? null : `${scheme}://${host}`;
}

// proxy-addr (behind Fastify's trustProxy) also knows these three names.
const TRUST_KEYWORDS = new Set(["loopback", "linklocal", "uniquelocal"]);

/** "true" and "false" as before; otherwise a comma-separated list of addresses, CIDR ranges or proxy-addr's keywords. Anything else is refused: a typo must not quietly trust nobody or everybody. */
export function parseTrustProxy(raw: string | undefined, settingName = `${brand.envPrefix}TRUST_PROXY`): boolean | string[] {
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  const entries = raw.split(/[\s,]+/).filter(Boolean);
  const valid = (e: string): boolean => {
    if (TRUST_KEYWORDS.has(e)) return true;
    const [addr = "", prefix, ...extra] = e.split("/");
    const version = isIP(addr);
    if (!version || extra.length > 0) return false;
    if (prefix === undefined) return true;
    return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128);
  };
  const bad = entries.find((e) => !valid(e));
  if (entries.length === 0 || bad !== undefined) {
    throw new SettingsError(`${settingName} must be true, false, or a list of addresses or CIDR ranges such as "172.20.0.2, 10.0.0.0/8", but it is "${raw}"${bad ? ` (${bad} is not one)` : ""}.`);
  }
  return entries;
}

export function readSettings(env: Record<string, string | undefined>): Settings {
  const name = (suffix: string) => `${brand.envPrefix}${suffix}`;
  const optional = (suffix: string): string | undefined => env[name(suffix)]?.trim() || undefined;
  const required = (suffix: string, example: string): string => {
    const v = optional(suffix);
    if (!v) throw new SettingsError(`${name(suffix)} is not set. Set it in the server's environment, for example ${name(suffix)}=${example}`);
    return v;
  };
  const integer = (suffix: string, fallback: number): number => {
    const raw = optional(suffix);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) throw new SettingsError(`${name(suffix)} must be a whole number above zero, but it is "${raw}".`);
    return n;
  };

  const dataDir = required("DATA_DIR", "/var/lib/nomad");
  const publicBaseUrl = required("PUBLIC_BASE_URL", "https://deploy.example.com");
  let parsed: URL | undefined;
  try {
    parsed = new URL(publicBaseUrl);
  } catch { /* said below */ }
  // Addresses are built as `<scheme>://<host>` and `new URL("/path", base)`, which drop a path: refuse one rather than half-honour it.
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new SettingsError(`${name("PUBLIC_BASE_URL")} must be a full URL (http or https) with no path, such as https://deploy.example.com, but it is "${publicBaseUrl}".`);
  }
  const pruneImageLayers = (): boolean => {
    const raw = optional("PRUNE_IMAGE_LAYERS");
    if (raw === undefined || raw === "true") return true;
    if (raw === "false") return false;
    throw new SettingsError(`${name("PRUNE_IMAGE_LAYERS")} must be true or false, but it is "${raw}".`);
  };
  // https at an IPv4 address is IP mode with a certificate for the address; at a name it is domain mode. An IPv6 address has neither.
  const ipVersion = isIP(parsed.hostname.replace(/^\[|\]$/g, ""));
  if (parsed.protocol === "https:" && ipVersion === 6) {
    throw new SettingsError(`${name("PUBLIC_BASE_URL")} is https at an IPv6 address, which this version does not support, but it is "${publicBaseUrl}". Use the IPv4 address, or a domain.`);
  }
  const appsDomain = parsed.protocol === "https:" && !ipVersion ? parsed.hostname : null;
  const ipTls = parsed.protocol === "https:" && ipVersion === 4;
  const serverIp = optional("SERVER_IP") ?? null;
  if (serverIp !== null && isIP(serverIp) !== 4) throw new SettingsError(`${name("SERVER_IP")} must be an IPv4 address, but it is "${serverIp}".`);
  const tlsIssuer = (optional("TLS_ISSUER") ?? "acme") as TlsIssuer;
  if (!tlsIssuers.includes(tlsIssuer)) throw new SettingsError(`${name("TLS_ISSUER")} must be one of ${tlsIssuers.join(", ")}, but it is "${tlsIssuer}".`);
  const acmeEmail = optional("ACME_EMAIL") ?? null;
  if (acmeEmail !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(acmeEmail)) throw new SettingsError(`${name("ACME_EMAIL")} must be an email address, but it is "${acmeEmail}".`);
  const caddyAdminUrl = optional("CADDY_ADMIN_URL") ?? "http://127.0.0.1:2019";
  const caddyHttpUrl = (): string | null => {
    const explicit = optional("CADDY_HTTP_URL");
    if (explicit === undefined) return caddyHttpUrlFor(caddyAdminUrl);
    try {
      new URL(explicit);
    } catch {
      throw new SettingsError(`${name("CADDY_HTTP_URL")} must be a full URL such as http://10.255.77.2, but it is "${explicit}".`);
    }
    return explicit;
  };
  // Reached at the same host as the HTTP address by default; a test that publishes Caddy on other ports sets it with its port.
  const caddyHttpsUrl = (): string | null => {
    const explicit = optional("CADDY_HTTPS_URL");
    if (explicit === undefined) return optional("CADDY_HTTP_URL") === undefined ? caddyHttpUrlFor(caddyAdminUrl, "https") : null;
    try {
      new URL(explicit);
    } catch {
      throw new SettingsError(`${name("CADDY_HTTPS_URL")} must be a full URL such as https://10.255.77.2, but it is "${explicit}".`);
    }
    return explicit;
  };
  const projectNetworkPool = (): string => {
    const raw = optional("PROJECT_NETWORK_POOL") ?? DEFAULT_PROJECT_NETWORK_POOL;
    try { return checkPool(raw); } catch (e) { throw new SettingsError(`${name("PROJECT_NETWORK_POOL")}: ${(e as Error).message}`); }
  };
  const hostLevel = (): number => {
    const raw = optional("HOST_LEVEL");
    if (raw === undefined) return 1;
    if (!/^\d+$/.test(raw)) throw new SettingsError(`${name("HOST_LEVEL")} must be a whole number, but it is "${raw}". The installer writes it.`);
    return Number(raw);
  };
  const accessLogFile = (): string | null => {
    const file = optional("ACCESS_LOG_FILE");
    return file && existsSync(dirname(file)) ? file : null;
  };
  /** A setting that is a bare origin (no path): its value, or what it should look like. */
  const originUrl = (suffix: string, fallback: string): string => {
    const raw = optional(suffix) ?? fallback;
    let u: URL | undefined;
    try { u = new URL(raw); } catch { /* said below */ }
    if (!u || !/^https?:$/.test(u.protocol) || u.pathname !== "/" || u.search || u.hash) {
      throw new SettingsError(`${name(suffix)} must be a full URL with no path, such as ${fallback}, but it is "${raw}".`);
    }
    return u.origin;
  };
  const dnsApiUrls = Object.fromEntries((["digitalocean", "porkbun", "cloudflare"] as const).flatMap((p) => {
    const suffix = `DNS_API_URL_${p.toUpperCase()}`;
    return optional(suffix) === undefined ? [] : [[p, originUrl(suffix, `https://api.${p}.com`)]];
  }));
  return {
    databaseUrl: required("DATABASE_URL", "postgres://user:password@localhost:5432/nomad"),
    dataDir,
    keyFile: optional("KEY_FILE") ?? join(dataDir, "secret.key"),
    host: optional("HOST") ?? "127.0.0.1",
    port: integer("PORT", 3000),
    publicBaseUrl,
    appsDomain,
    ipTls,
    serverIp,
    tlsIssuer,
    acmeEmail,
    caddyAdminUrl,
    caddyHttpUrl: caddyHttpUrl(),
    caddyHttpsUrl: appsDomain || ipTls ? caddyHttpsUrl() : null,
    appsNetwork: optional("APPS_NETWORK") ?? DEFAULT_APPS_NETWORK,
    projectNetworkPool: projectNetworkPool(),
    hostLevel: hostLevel(),
    caddyContainer: optional("CADDY_CONTAINER") ?? "nomad-caddy",
    trustProxy: parseTrustProxy(optional("TRUST_PROXY")),
    maxUploadBytes: integer("MAX_UPLOAD_BYTES", 512 * 1024 * 1024),
    logLevel: optional("LOG_LEVEL") ?? "info",
    pruneImageLayers: pruneImageLayers(),
    githubWebUrl: originUrl("GITHUB_WEB_URL", "https://github.com"),
    githubApiUrl: originUrl("GITHUB_API_URL", "https://api.github.com"),
    dnsApiUrls,
    accessLogFile: accessLogFile(),
    geoDb: optional("GEO_DB") ?? "/opt/geo/dbip-country-lite.mmdb",
    dashboardDir: optional("DASHBOARD_DIR") ?? fileURLToPath(new URL("../../../dashboard/dist/", import.meta.url)),
  };
}
