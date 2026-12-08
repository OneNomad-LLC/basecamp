import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import net from "node:net";
import { defaultAdminUrl } from "../proxy/caddy.ts";

// Where a webhook may go. The server sends to an address a project admin typed, so by default it refuses any that is not on the public internet:
// loopback, private (RFC 1918, fc00::/7), link-local, CGNAT (100.64/10), the unspecified address, multicast and reserved ranges. The Docker networks
// the platform makes live in the private ranges, so they are covered. The owner may allow private targets (a receiver on the LAN).
// The check is made when the address is saved and again at every send, on the addresses the name resolves to NOW; the send then connects to the
// address that was checked, so a name that answers differently a moment later cannot change where the message goes (DNS rebinding).

export const PRIVATE_TARGET_MESSAGE = "This address is on a private network. The owner can allow private targets in the notification settings.";

const blockedV4 = (a: number, b: number): boolean =>
  a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;

/** The eight 16-bit groups of an IPv6 address (any notation: `::` compression, an embedded dotted IPv4 tail). */
function groupsOf(ip: string): number[] {
  let s = ip.split("%")[0]!;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) s = `${s.slice(0, s.length - dotted[0].length)}0:0`;
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const r = rest ? rest.split(":") : [];
  const all = rest === undefined ? h : [...h, ...Array<string>(8 - h.length - r.length).fill("0"), ...r];
  const g = all.map((x) => parseInt(x, 16));
  if (dotted) { g[6] = (Number(dotted[1]) << 8) | Number(dotted[2]); g[7] = (Number(dotted[3]) << 8) | Number(dotted[4]); }
  return g;
}

/** True when a message must not be sent to this address. Anything that is not an IP address is blocked. */
export function isBlockedAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = net.isIP(bare);
  if (kind === 4) { const [a, b] = bare.split(".").map(Number); return blockedV4(a!, b!); }
  if (kind !== 6) return true;
  const g = groupsOf(bare);
  const v4 = (): boolean => blockedV4(g[6]! >> 8, g[6]! & 255);
  if (g.slice(0, 7).every((x) => x === 0)) return g[7]! <= 1; // :: and ::1
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4(); // IPv4-mapped and IPv4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4(); // NAT64
  return (g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00;
}

// Never reachable, even with allowPrivate: link-local (the cloud metadata address) and the server's own admin network (install/compose.yml, nomad_admin), where Caddy's admin API answers without a login.
// The range is the /29 around Caddy's admin address (install.sh may pick another subnet than 10.255.77); loopback or a name falls back to the default.
function adminNet(): number[] {
  try {
    const host = new URL(defaultAdminUrl()).hostname;
    if (net.isIPv4(host) && !host.startsWith("127.")) { const o = host.split(".").map(Number); return [o[0]!, o[1]!, o[2]!, o[3]! & ~7]; }
  } catch { /* the default applies */ }
  return [10, 255, 77, 0];
}
export function neverAllowed(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = net.isIP(bare);
  if (kind === 0) return true;
  let o: number[];
  if (kind === 4) o = bare.split(".").map(Number);
  else {
    const g = groupsOf(bare);
    if (g.slice(0, 7).every((x) => x === 0)) return g[7] === 0;
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    const mapped = g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0) || (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0));
    if (!mapped) return false;
    o = [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255];
  }
  const a = adminNet();
  return o[0] === 0 || (o[0] === 169 && o[1] === 254) || (o[0] === a[0] && o[1] === a[1] && o[2] === a[2] && (o[3]! & ~7) === a[3]);
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true });

export type Resolved = { ok: true; address: string; family: 4 | 6 } | { ok: false; refused: "private" | "unresolved" };

/**
 * The address to connect to for this URL's host, or why not. The URL parser has already turned decimal, octal and hex forms
 * (`http://2130706433/`, `http://0177.0.0.1/`) into dotted form. With `allowPrivate`, only `neverAllowed` addresses are refused.
 */
export async function resolveTarget(url: string, allowPrivate: boolean, lookup: Lookup = systemLookup): Promise<Resolved> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  let addresses: { address: string; family: number }[];
  if (net.isIP(host)) addresses = [{ address: host, family: net.isIP(host) }];
  else {
    try { addresses = await lookup(host); } catch { return { ok: false, refused: "unresolved" }; }
    if (addresses.length === 0) return { ok: false, refused: "unresolved" };
  }
  if (addresses.some((a) => (allowPrivate ? neverAllowed(a.address) : isBlockedAddress(a.address)))) return { ok: false, refused: "private" };
  const first = addresses[0]!;
  return { ok: true, address: first.address, family: first.family === 6 ? 6 : 4 };
}

/** POSTs JSON to the URL (or `extra.headers`, which may name another content type; `extra.ca` is for tests with a certificate of their own), connecting to `target` (already checked) with the URL's own Host header and TLS name. Resolves with the status; redirects are not followed. */
export function postJson(url: string, body: string, target: { address: string; family: 4 | 6 }, timeoutMs: number, extra: { headers?: Record<string, string>; ca?: string } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const send = u.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(u, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "NomadBasecamp-Notifications", ...extra.headers, "content-length": Buffer.byteLength(body) }, agent: false, ...(extra.ca ? { ca: extra.ca } : {}),
      // Pin the connection to the address that was checked. Node asks for every address with `all` when it tries several.
      lookup: (_h, opts, cb) => (opts && (opts as { all?: boolean }).all ? (cb as (e: null, a: unknown) => void)(null, [{ address: target.address, family: target.family }]) : cb(null, target.address, target.family)),
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("timeout"), { name: "TimeoutError" })));
    req.on("error", reject);
    req.end(body);
  });
}
