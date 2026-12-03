import { isIP } from "node:net";
import { join } from "node:path";
import { brand } from "@nomad-deploy/schema/brand";

// Start-up settings, read from environment variables that begin with brand.envPrefix.
// Required: DATABASE_URL, DATA_DIR, PUBLIC_BASE_URL. Everything else has a default.

export const DEFAULT_APPS_NETWORK = "nomad-apps";

export interface Settings {
  databaseUrl: string;
  dataDir: string;
  keyFile: string;
  host: string;
  port: number;
  publicBaseUrl: string;
  caddyAdminUrl: string;
  /**
   * Where the server reaches Caddy's HTTP listener, to check through the proxy that a new version is reachable before
   * traffic is switched to it. Unset: the admin address's host on port 80, unless that host is this machine (Caddy's
   * ports are then published somewhere the server cannot know); null means no check through the proxy.
   */
  caddyHttpUrl: string | null;
  /** The Docker network app containers join. Caddy must be attached to it too. */
  appsNetwork: string;
  /** Whose X-Forwarded-For is believed: true (anyone: only when nothing but the proxy can reach the server), false, or addresses and CIDR ranges. */
  trustProxy: boolean | string[];
  maxUploadBytes: number;
  logLevel: string;
  /**
   * Whether the server clears unused image layers on the Docker daemon when it starts (ND_PRUNE_IMAGE_LAYERS, default
   * true). Right on a server that has Docker to itself. Turn it off where other software or other servers share the
   * daemon (a developer machine, a CI runner): a layer it clears can be the one another build has just taken from the
   * cache, and that build then fails with "lease does not exist", "CreateDiff: NotFound" or "unable to find image".
   */
  pruneImageLayers: boolean;
}

export class SettingsError extends Error {}

/** In the installed stack the admin address is Caddy's own address (10.255.77.2), and Caddy listens on its port 80 there. */
export function caddyHttpUrlFor(adminUrl: string): string | null {
  const host = new URL(adminUrl).hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" ? null : `http://${host}`;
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
  return {
    databaseUrl: required("DATABASE_URL", "postgres://user:password@localhost:5432/nomad"),
    dataDir,
    keyFile: optional("KEY_FILE") ?? join(dataDir, "secret.key"),
    host: optional("HOST") ?? "127.0.0.1",
    port: integer("PORT", 3000),
    publicBaseUrl,
    caddyAdminUrl,
    caddyHttpUrl: caddyHttpUrl(),
    appsNetwork: optional("APPS_NETWORK") ?? DEFAULT_APPS_NETWORK,
    trustProxy: parseTrustProxy(optional("TRUST_PROXY")),
    maxUploadBytes: integer("MAX_UPLOAD_BYTES", 512 * 1024 * 1024),
    logLevel: optional("LOG_LEVEL") ?? "info",
    pruneImageLayers: pruneImageLayers(),
  };
}
