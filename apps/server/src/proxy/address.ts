import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { eq } from "drizzle-orm";
import { apiError, ApiException } from "@onenomad/schema/errors";
import type { DbOrTx } from "../db/client.ts";
import { app, environment, project, server } from "../db/schema.ts";

const MAX_LABEL = 63;
const HASH_LENGTH = 8;

const clean = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Slugs that are already valid and hold no dash pass through unchanged. Anything cleaned up, cut short or
// holding a dash gets a hash of the original parts, so "Web App" and "web-app" differ, and so do
// ("a-b", "c") and ("a", "b-c"), which would otherwise both read "a-b-c". `slugParts` is how many leading
// parts are slugs (app and project); a dash in the last part, a preview branch, is already told apart by its hash.
// A production label without a hash has exactly two dash-separated groups; one with a hash has at least four.
// The route switch also refuses to take over another app's route, so a hash collision cannot move traffic.
function hostLabel(parts: string[], slugParts = 2): string {
  const cleaned = parts.map(clean);
  const joined = cleaned.filter(Boolean).join("-");
  const dashed = parts.slice(0, slugParts).some((p) => p.includes("-"));
  // A preview's label is never plain when it ends like a hashed one ("-" and eight hex digits): a branch named after the hash of a
  // production label cannot then equal it.
  const looksHashed = parts.length > slugParts && new RegExp(`-[0-9a-f]{${HASH_LENGTH}}$`).test(joined);
  if (joined && joined.length <= MAX_LABEL && !dashed && !looksHashed && cleaned.every((c, i) => c === parts[i])) return joined;
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, HASH_LENGTH);
  const base = joined.slice(0, MAX_LABEL - HASH_LENGTH - 1).replace(/-+$/, "");
  return base ? `${base}-${hash}` : hash;
}

// sslip.io reads the IP out of the name: dots (IPv4) and colons (IPv6) become hyphens.
function ipLabel(ip: string): string {
  if (isIPv4(ip)) return ip.replaceAll(".", "-");
  if (isIPv6(ip) && !ip.includes("%")) {
    // A label cannot start or end with a hyphen, and "0::1" is the same address as "::1".
    return ip.toLowerCase().replace(/^:/, "0:").replace(/:$/, ":0").replaceAll(/[:.]/g, "-");
  }
  throw new ServerAddressError(ip);
}

/**
 * The server's address cannot make an automatic address: it is a name, not an IP. Phase 1 builds `<app>-<project>.<ip>.sslip.io`.
 * `<app>-<project>.<domain>` would resolve only if the owner had set a wildcard record, which this version cannot know, so a
 * domain fails with what to do instead. Phase 2 adds wildcard domains.
 */
export class ServerAddressError extends ApiException {
  constructor(address: string) {
    super(
      apiError(
        "validation_failed",
        { reason: "server_address", serverIp: address },
        {
          message: `"${address}" is not an IP address, so no automatic address can be made from it.`,
          hint: "Set the server's public IPv4 or IPv6 address, then try again.",
        },
      ),
    );
  }
}

/** A stored server address without its port or IPv6 brackets: "203.0.113.5:8080" and "[2001:db8::1]" give the host alone. */
export function bareHost(address: string): string {
  const v = address.trim();
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(v) ?? /^([^:]+):\d+$/.exec(v);
  return m ? m[1]! : v;
}

/**
 * The address of an app environment. With `domain` (a server installed with `https://<domain>`) it is one label below
 * that domain, `<label>.<domain>`, which needs the wildcard DNS record; without it, `<label>.<ip with dashes>.sslip.io`.
 * The label is the same in both: see hostLabel.
 */
export function autoAddress(input: {
  appSlug: string;
  projectSlug: string;
  serverIp: string;
  previewBranch?: string;
  domain?: string | null;
}): string {
  const parts = [input.appSlug, input.projectSlug, ...(input.previewBranch ? [input.previewBranch] : [])];
  if (input.domain) return `${hostLabel(parts)}.${input.domain.toLowerCase()}`;
  return `${hostLabel(parts)}.${ipLabel(bareHost(input.serverIp))}.sslip.io`;
}

/**
 * The hostname of the object storage (task 6.5): `s3.<domain>` on a server with a domain, else `s3.<ip with dashes>.sslip.io`. One level below the domain like an app,
 * and no app can have it: an app's label always holds a dash (see hostLabel). One name per server, path style, so no wildcard certificate.
 */
export function s3Hostname(input: { serverIp: string; domain?: string | null }): string {
  return input.domain ? `s3.${input.domain.toLowerCase()}` : `s3.${ipLabel(bareHost(input.serverIp))}.sslip.io`;
}

/** The app, its project, its server or its environment is gone, so there is no address to make. */
export class AddressNotFoundError extends Error {
  constructor() { super("The app, its project or its server no longer exists."); }
}

/** The hostname an environment is served on. Production of an app: `<app>-<project>[-<hash>].<server ip>.sslip.io`, or `.<domain>` on a server with a domain (see hostLabel). */
export const hostnameColumns = { appSlug: app.slug, projectSlug: project.slug, serverIp: server.address, domain: server.wildcardDomain, kind: environment.kind, branch: environment.branch };
/** The hostname made from a row of `hostnameColumns`. Throws what `autoAddress` throws. */
export const hostnameOf = (row: { appSlug: string; projectSlug: string; serverIp: string; domain: string | null; kind: string; branch: string | null }): string =>
  autoAddress({ appSlug: row.appSlug, projectSlug: row.projectSlug, serverIp: row.serverIp, domain: row.domain, ...(row.kind === "preview" && row.branch ? { previewBranch: row.branch } : {}) });

export async function routeHostname(db: DbOrTx, d: { appId: string; environmentId: string }): Promise<string> {
  const [row] = await db.select(hostnameColumns)
    .from(app)
    .innerJoin(project, eq(project.id, app.projectId))
    .innerJoin(server, eq(server.id, app.serverId))
    .innerJoin(environment, eq(environment.id, d.environmentId))
    .where(eq(app.id, d.appId));
  if (!row) throw new AddressNotFoundError();
  return hostnameOf(row);
}
