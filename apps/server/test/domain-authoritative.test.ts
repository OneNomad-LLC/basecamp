import { describe, expect, it } from "vitest";
import { authoritativeResolver, checkDomain, type Resolver } from "../src/domains/dns.ts";

// Domain checks ask the zone's own nameservers, so a stale answer cached on this machine cannot fail a domain that points here.

const none = (code: string) => Object.assign(new Error(code), { code });
const SERVER = { serverIp: "104.131.175.55", automaticAddress: null };

/** This machine's DNS: Vercel's old addresses still cached for grvwines.com, the zone's nameservers at ns1/ns2.zone.test. */
function system(nsLookup: (name: string) => Promise<string[]>) {
  const asked: string[] = [];
  return {
    asked,
    resolveNs: async (name: string) => { asked.push(`ns ${name}`); return nsLookup(name); },
    resolve4: async (name: string) => {
      asked.push(`a ${name}`);
      if (name === "ns1.zone.test") return ["198.51.44.13"];
      if (name === "ns2.zone.test") return ["198.51.45.13"];
      return ["216.150.1.65"];
    },
    resolveCname: async () => { throw none("ENODATA"); },
  };
}
const zoneAt = (zone: string) => async (name: string) => (name === zone ? ["ns1.zone.test", "ns2.zone.test"] : Promise.reject(none("ENODATA")));

describe("authoritativeResolver", () => {
  it("answers from the zone's nameservers, not the stale cache, and finds the zone from a subdomain", async () => {
    const sys = system(zoneAt("grvwines.com"));
    const servers: string[][] = [];
    const fresh: Resolver = { resolve4: async () => [SERVER.serverIp], resolveCname: async () => { throw none("ENODATA"); } };
    const r = authoritativeResolver(sys, (s) => { servers.push(s); return fresh; });
    expect((await checkDomain(r, "grvwines.com", SERVER)).passed).toBe(true);
    expect((await checkDomain(r, "www.grvwines.com", SERVER)).passed).toBe(true);
    expect(servers[0]).toEqual(["198.51.44.13", "198.51.45.13"]);
    expect(sys.asked).toContain("ns www.grvwines.com"); // tried first, then its parent
  });

  it("takes the zone's own 'no such record' as the answer", async () => {
    const r = authoritativeResolver(system(zoneAt("example.com")), () => ({ resolve4: async () => { throw none("ENOTFOUND"); }, resolveCname: async () => { throw none("ENODATA"); } }));
    const c = await checkDomain(r, "example.com", SERVER);
    expect(c.passed).toBe(false);
    expect(c.found).toEqual([]);
  });

  it("falls back to this machine's DNS when the nameservers cannot be found or do not answer", async () => {
    const noZone = authoritativeResolver(system(async () => Promise.reject(none("ESERVFAIL"))), () => { throw new Error("not asked"); });
    expect(await noZone.resolve4("grvwines.com")).toEqual(["216.150.1.65"]);
    const timedOut = authoritativeResolver(system(zoneAt("grvwines.com")), () => ({ resolve4: async () => { throw none("ETIMEOUT"); }, resolveCname: async () => { throw none("ETIMEOUT"); } }));
    expect(await timedOut.resolve4("grvwines.com")).toEqual(["216.150.1.65"]);
  });
});
