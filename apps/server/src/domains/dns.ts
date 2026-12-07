import { promises as dns } from "node:dns";

// Checks, from this server, that a custom domain's name points at it. The resolver is a parameter so tests give their own answers.

export interface Resolver {
  resolve4(name: string): Promise<string[]>;
  resolveCname(name: string): Promise<string[]>;
  /** A zone's nameservers, for the DNS connections; a test resolver without it means "not checked". */
  resolveNs?(name: string): Promise<string[]>;
  /** IPv6 addresses, for turning an ALIAS into records when a zone is copied; a test resolver without it gives none. */
  resolve6?(name: string): Promise<string[]>;
}

/** The machine's own DNS. A name with no such record rejects with ENODATA or ENOTFOUND, which `checkDomain` reads as "none". */
export const systemResolver: Resolver = { resolve4: (n) => dns.resolve4(n), resolveCname: (n) => dns.resolveCname(n), resolveNs: (n) => dns.resolveNs(n), resolve6: (n) => dns.resolve6(n) };

/**
 * Asks the name's own nameservers, so a record just changed is seen at once and a cached old answer on this machine (a cloud
 * resolver can keep one for many minutes past its TTL) never marks a working domain invalid. The zone is the closest parent with NS
 * records; its nameservers are found, and their addresses read, through `system`. When that or the nameservers fail, `system`
 * answers instead, so a check is never worse than before.
 */
export function authoritativeResolver(system: Resolver & { resolveNs(name: string): Promise<string[]> }, at: (servers: string[]) => Resolver): Resolver {
  const nameservers = async (name: string): Promise<string[]> => {
    const labels = name.replace(/\.$/, "").split(".");
    for (let i = 0; i < labels.length - 1; i++) {
      const ns = await system.resolveNs(labels.slice(i).join(".")).catch(() => []);
      if (ns.length > 0) return (await Promise.all(ns.map((n) => system.resolve4(n).catch(() => [])))).flat();
    }
    return [];
  };
  const ask = <K extends "resolve4" | "resolveCname">(kind: K) => async (name: string): Promise<string[]> => {
    const servers = await nameservers(name);
    if (servers.length > 0) {
      try { return await at(servers)[kind](name); } catch (e) {
        if (NONE.has((e as { code?: string }).code ?? "")) throw e; // the zone's own "no such record" is the answer
      }
    }
    return system[kind](name);
  };
  return { resolve4: ask("resolve4"), resolveCname: ask("resolveCname"), resolveNs: system.resolveNs };
}

/** What custom-domain checks use: the zone's own nameservers, falling back to the machine's DNS. */
export const domainResolver: Resolver = authoritativeResolver(systemResolver as Resolver & { resolveNs(name: string): Promise<string[]> }, (servers) => {
  const r = new dns.Resolver({ timeout: 3000, tries: 2 });
  r.setServers(servers);
  return { resolve4: (n) => r.resolve4(n), resolveCname: (n) => r.resolveCname(n) };
});

export interface DomainCheck {
  passed: boolean;
  expected: string;
  found: string[];
  message: string;
  /** The answer could not be read (a timeout, a broken resolver), which says nothing about where the name points: the background checker leaves a domain's state alone. */
  unreadable?: true;
}

const NONE = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);
const MAX_HOPS = 8;

/** The records for one name, or null when there are none. Any other failure (a timeout, a broken resolver) is reported by its code. */
async function lookup<T>(read: () => Promise<T[]>): Promise<{ values: T[] } | { failed: string }> {
  try {
    const values = await read();
    return { values };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "unknown error";
    return NONE.has(code) ? { values: [] } : { failed: code };
  }
}

/**
 * Passes when an A record for the name is the server's address, or a chain of CNAMEs from it reaches `automaticAddress` (the app's
 * own name, domain mode) or ends at an A record that is the server's address. Anything else is reported as what DNS said.
 */
export async function checkDomain(r: Resolver, hostname: string, want: { serverIp: string; automaticAddress: string | null }): Promise<DomainCheck> {
  const expected = `an A record for ${hostname} pointing to ${want.serverIp}${want.automaticAddress ? `, or a CNAME pointing to ${want.automaticAddress}` : ""}`;
  const found: string[] = [];
  let name = hostname;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const a = await lookup(() => r.resolve4(name));
    if ("failed" in a) return { passed: false, unreadable: true, expected, found, message: `DNS could not be read for ${name} (${a.failed}). Try again in a minute.` };
    if (a.values.length > 0) {
      found.push(...a.values.map((v) => `A ${v}`));
      const passed = a.values.includes(want.serverIp);
      return {
        passed, expected, found,
        message: passed
          ? `${hostname} points at this server (${found.join(", ")}).`
          : `${name} points to ${a.values.join(", ")}, not to this server (${want.serverIp}). Change the record, wait for DNS to update (it can take a while), then verify again.`,
      };
    }
    const c = await lookup(() => r.resolveCname(name));
    if ("failed" in c) return { passed: false, unreadable: true, expected, found, message: `DNS could not be read for ${name} (${c.failed}). Try again in a minute.` };
    const next = c.values[0]?.toLowerCase().replace(/\.$/, "");
    if (!next) break;
    found.push(`CNAME ${next}`);
    if (want.automaticAddress && next === want.automaticAddress.toLowerCase()) {
      return { passed: true, expected, found, message: `${hostname} is an alias of ${next}, this app's automatic address.` };
    }
    name = next;
  }
  return {
    passed: false, expected, found,
    message: found.length === 0
      ? `No DNS record was found for ${hostname}. Create the record, wait for DNS to update (it can take a while), then verify again.`
      : `${hostname} does not lead to this server (${found.join(", ")}). Change the record to point at ${want.serverIp}, then verify again.`,
  };
}
