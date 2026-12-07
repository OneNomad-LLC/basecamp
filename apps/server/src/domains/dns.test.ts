import { describe, expect, it } from "vitest";
import { checkDomain, type Resolver } from "./dns.ts";

const IP = "203.0.113.5";
const AUTO = "web-shop.example.com";

/** A resolver with a fixed zone: names map to A addresses or a CNAME target; anything else is NXDOMAIN (ENOTFOUND). */
function zone(z: Record<string, { a?: string[]; cname?: string }>, failWith?: string): Resolver {
  const none = () => Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  return {
    resolve4: async (n) => { if (failWith) throw Object.assign(new Error("x"), { code: failWith }); const r = z[n]?.a; if (!r) throw none(); return r; },
    resolveCname: async (n) => { if (failWith) throw Object.assign(new Error("x"), { code: failWith }); const r = z[n]?.cname; if (!r) throw Object.assign(new Error("no data"), { code: "ENODATA" }); return [r]; },
  };
}
const want = { serverIp: IP, automaticAddress: null };

describe("checking a custom domain's DNS", () => {
  it("passes on an A record that is the server's address", async () => {
    const r = await checkDomain(zone({ "shop.example.org": { a: [IP] } }), "shop.example.org", want);
    expect(r).toMatchObject({ passed: true, found: [`A ${IP}`] });
  });

  it("passes when the server's address is one of several", async () => {
    expect((await checkDomain(zone({ "shop.example.org": { a: ["198.51.100.1", IP] } }), "shop.example.org", want)).passed).toBe(true);
  });

  it("fails on another address and says what it found and what it wanted", async () => {
    const r = await checkDomain(zone({ "shop.example.org": { a: ["198.51.100.1"] } }), "shop.example.org", want);
    expect(r.passed).toBe(false);
    expect(r.found).toEqual(["A 198.51.100.1"]);
    expect(r.expected).toContain(IP);
    expect(r.message).toContain("198.51.100.1");
    expect(r.message).toContain(IP);
  });

  it("fails on a name that does not exist (NXDOMAIN) with nothing found", async () => {
    const r = await checkDomain(zone({}), "nope.example.org", want);
    expect(r).toMatchObject({ passed: false, found: [] });
    expect(r.message).toMatch(/No DNS record/);
  });

  it("passes on a CNAME to the app's automatic address, in any letter case and with a trailing dot", async () => {
    const r = await checkDomain(zone({ "shop.example.org": { cname: "Web-Shop.Example.com." } }), "shop.example.org", { serverIp: IP, automaticAddress: AUTO });
    expect(r).toMatchObject({ passed: true, found: [`CNAME ${AUTO}`] });
  });

  it("passes on a chain of CNAMEs that ends at an A record of the server", async () => {
    const r = await checkDomain(zone({ "shop.example.org": { cname: "edge.example.net" }, "edge.example.net": { cname: "origin.example.net" }, "origin.example.net": { a: [IP] } }), "shop.example.org", want);
    expect(r).toMatchObject({ passed: true, found: ["CNAME edge.example.net", "CNAME origin.example.net", `A ${IP}`] });
  });

  it("fails on a CNAME chain that ends at another address, or at a name with nothing", async () => {
    const wrong = await checkDomain(zone({ "shop.example.org": { cname: "x.example.net" }, "x.example.net": { a: ["198.51.100.9"] } }), "shop.example.org", want);
    expect(wrong).toMatchObject({ passed: false, found: ["CNAME x.example.net", "A 198.51.100.9"] });
    const dangling = await checkDomain(zone({ "shop.example.org": { cname: "x.example.net" } }), "shop.example.org", want);
    expect(dangling.passed).toBe(false);
    expect(dangling.message).toMatch(/does not lead to this server/);
  });

  it("gives up on a CNAME loop instead of following it forever", async () => {
    const r = await checkDomain(zone({ "a.example.org": { cname: "b.example.org" }, "b.example.org": { cname: "a.example.org" } }), "a.example.org", want);
    expect(r.passed).toBe(false);
  });

  it("reports a resolver failure as one, not as a missing record", async () => {
    const r = await checkDomain(zone({}, "ETIMEOUT"), "shop.example.org", want);
    expect(r.passed).toBe(false);
    expect(r.message).toContain("ETIMEOUT");
  });
});
