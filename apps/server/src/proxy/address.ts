import { createHash } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
import { apiError, ApiException } from "@nomad-deploy/schema/errors";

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
  if (joined && joined.length <= MAX_LABEL && !dashed && cleaned.every((c, i) => c === parts[i])) return joined;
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
        { serverIp: address },
        {
          message: `"${address}" is not an IP address, so no automatic address can be made from it.`,
          hint: "Set the server's public IPv4 or IPv6 address, then try again.",
        },
      ),
    );
  }
}

/**
 * A stored server address without its port or IPv6 brackets. Installs made before setup stored the bare host hold
 * "203.0.113.5:8080" or "[2001:db8::1]"; this is how those are read, so no migration is needed.
 */
export function bareHost(address: string): string {
  const v = address.trim();
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(v) ?? /^([^:]+):\d+$/.exec(v);
  return m ? m[1]! : v;
}

export function autoAddress(input: {
  appSlug: string;
  projectSlug: string;
  serverIp: string;
  previewBranch?: string;
}): string {
  const parts = [input.appSlug, input.projectSlug, ...(input.previewBranch ? [input.previewBranch] : [])];
  return `${hostLabel(parts)}.${ipLabel(bareHost(input.serverIp))}.sslip.io`;
}
