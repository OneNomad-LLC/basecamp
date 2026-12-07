import { BlockList, isIP } from "node:net";
import { parseAddressOrRange, type FirewallCondition, type FirewallRateLimit } from "@onenomad/schema/entities/firewall";

// The firewall's rule matcher (task 10.3): a rule's conditions compiled once, when the policy is loaded, so that a request costs a few string comparisons and one range lookup.

/** What a rule can look at: the request as the gate was told of it. */
export interface Facts {
  clientIp: string;
  country: string | null;
  path: string;
  method: string;
  host: string;
  userAgent: string;
}

export interface RuleSpec {
  id: string;
  name: string;
  action: string;
  conditions: readonly FirewallCondition[];
  rateLimit: FirewallRateLimit | null;
}
export interface CompiledRule {
  id: string;
  name: string;
  action: string;
  rateLimit: FirewallRateLimit | null;
  matches(f: Facts): boolean;
}

/** An address as `net` wants it: an IPv4 address in its IPv6-mapped form (`::ffff:1.2.3.4`) is the IPv4 address. */
const plain = (ip: string): string => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip);

function addressList(values: readonly string[]): BlockList {
  const list = new BlockList();
  for (const v of values) {
    const parsed = parseAddressOrRange(v);
    if (!parsed) continue; // the API refuses these; a stored one that is bad matches nothing
    const [written, bits] = parsed.split("/") as [string, string | undefined];
    const addr = plain(written);
    const type = isIP(addr) === 6 ? "ipv6" : "ipv4";
    // A range written in the mapped form counts its prefix over 128 bits, 96 of them the `::ffff:` in front: one shorter than 96 is no range of IPv4 addresses, and `net` refuses it below.
    const prefix = Number(bits) - (addr === written ? 0 : 96);
    try {
      if (bits === undefined) list.addAddress(addr, type);
      else list.addSubnet(addr, prefix, type);
    } catch { /* what `net` refuses matches nothing: one bad entry must not stop every other rule from loading */ }
  }
  return list;
}

/** Whether an address is on the list. An address that is not one is on no list. */
export function compileBlocks(values: readonly string[]): (ip: string) => boolean {
  if (values.length === 0) return () => false;
  const list = addressList(values);
  return (ip) => {
    const a = plain(ip);
    const family = isIP(a);
    return family !== 0 && list.check(a, family === 6 ? "ipv6" : "ipv4");
  };
}

type Test = (f: Facts) => boolean;
const bare = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

function compileCondition(c: FirewallCondition): Test {
  const any = (test: (actual: string, value: string) => boolean, read: (f: Facts) => string | null, fold: (s: string) => string): Test => {
    const values = c.values.map(fold);
    return (f) => { const actual = read(f); return actual !== null && values.some((v) => test(fold(actual), v)); };
  };
  const keep = (s: string) => s;
  const lower = (s: string) => s.toLowerCase();
  const upper = (s: string) => s.toUpperCase();
  const read: Record<FirewallCondition["field"], (f: Facts) => string | null> = {
    ip: (f) => f.clientIp, country: (f) => f.country, path: (f) => f.path, method: (f) => f.method, host: (f) => f.host, user_agent: (f) => f.userAgent,
  };
  const fold = c.field === "path" ? keep : c.field === "country" || c.field === "method" ? upper : lower;
  const part: Record<string, (a: string, v: string) => boolean> = {
    // A path equals another with or without its trailing slash (`/admin` and `/admin/` are one page to most servers); the others compare as written.
    is: c.field === "path" ? (a, v) => bare(a) === bare(v) : (a, v) => a === v, is_not: c.field === "path" ? (a, v) => bare(a) === bare(v) : (a, v) => a === v, starts_with: (a, v) => a.startsWith(v), ends_with: (a, v) => a.endsWith(v), contains: (a, v) => a.includes(v),
  };
  if (c.field === "ip") {
    const list = compileBlocks(c.values);
    return c.op === "is_not" ? (f) => !list(f.clientIp) : (f) => list(f.clientIp);
  }
  const test = any(part[c.op]!, read[c.field], fold);
  // An unknown country is not in any list: `is_not` holds for it.
  return c.op === "is_not" ? (f) => !test(f) : test;
}

export function compileRule(r: RuleSpec): CompiledRule {
  const tests = r.conditions.map(compileCondition);
  return { id: r.id, name: r.name, action: r.action, rateLimit: r.rateLimit, matches: (f) => tests.every((t) => t(f)) };
}
