import { describe, expect, it } from "vitest";
import type { FirewallCondition } from "@onenomad/schema/entities/firewall";
import { compileBlocks, compileRule, type Facts } from "./match.ts";

const facts: Facts = { clientIp: "203.0.113.7", country: "NL", path: "/admin/users", method: "POST", host: "shop-acme.1-2-3-4.sslip.io", userAgent: "Mozilla/5.0 (X11) Firefox/130" };
const rule = (conditions: FirewallCondition[]) => compileRule({ id: "fwr_1", name: "r", action: "deny", conditions, rateLimit: null });
const holds = (c: FirewallCondition, f: Partial<Facts> = {}) => rule([c]).matches({ ...facts, ...f });

describe("the rule matcher: one condition", () => {
  it("matches an IP address and a CIDR range, v4 and v6, and an address in the v4-mapped form", () => {
    expect(holds({ field: "ip", op: "is", values: ["203.0.113.7"] })).toBe(true);
    expect(holds({ field: "ip", op: "is", values: ["203.0.113.8"] })).toBe(false);
    expect(holds({ field: "ip", op: "is", values: ["198.51.100.0/24", "203.0.113.0/24"] })).toBe(true);
    expect(holds({ field: "ip", op: "is", values: ["203.0.113.0/24"] }, { clientIp: "203.0.114.1" })).toBe(false);
    expect(holds({ field: "ip", op: "is", values: ["2001:db8::/32"] }, { clientIp: "2001:db8:1::5" })).toBe(true);
    expect(holds({ field: "ip", op: "is", values: ["2001:db8::/32"] }, { clientIp: "2001:db9::5" })).toBe(false);
    expect(holds({ field: "ip", op: "is", values: ["203.0.113.0/24"] }, { clientIp: "::ffff:203.0.113.7" })).toBe(true);
    expect(holds({ field: "ip", op: "is_not", values: ["203.0.113.0/24"] })).toBe(false);
    expect(holds({ field: "ip", op: "is_not", values: ["198.51.100.0/24"] })).toBe(true);
  });

  it("takes an entry written in the v4-mapped form as the IPv4 address or range it is, and one it cannot use as matching nothing", () => {
    expect(holds({ field: "ip", op: "is", values: ["::ffff:203.0.113.7"] })).toBe(true);
    expect(holds({ field: "ip", op: "is", values: ["::ffff:203.0.113.8"] })).toBe(false);
    expect(holds({ field: "ip", op: "is", values: ["::ffff:203.0.113.0/120"] })).toBe(true);
    expect(holds({ field: "ip", op: "is", values: ["::ffff:203.0.113.0/120"] }, { clientIp: "203.0.114.1" })).toBe(false);
    expect(holds({ field: "ip", op: "is", values: ["::ffff:203.0.113.0/64", "203.0.113.7"] })).toBe(true); // a mapped range wider than IPv4 matches nothing, and the entry after it still counts
    expect(compileBlocks(["::ffff:203.0.113.7"])("203.0.113.7")).toBe(true);
  });

  it("does not match a client address that is not an address", () => {
    expect(holds({ field: "ip", op: "is", values: ["0.0.0.0/0"] }, { clientIp: "not-an-ip" })).toBe(false);
  });

  it("matches a country, ignoring case; an unknown country is in no list and not in every other", () => {
    expect(holds({ field: "country", op: "is", values: ["nl", "DE"] })).toBe(true);
    expect(holds({ field: "country", op: "is", values: ["DE"] })).toBe(false);
    expect(holds({ field: "country", op: "is_not", values: ["NL"] })).toBe(false);
    expect(holds({ field: "country", op: "is_not", values: ["DE"] })).toBe(true);
    expect(holds({ field: "country", op: "is", values: ["NL"] }, { country: null })).toBe(false);
    expect(holds({ field: "country", op: "is_not", values: ["NL"] }, { country: null })).toBe(true);
  });

  it("takes a path with and without its trailing slash as one for `is` and `is_not`, and the root as itself", () => {
    expect(holds({ field: "path", op: "is", values: ["/admin"] }, { path: "/admin/" })).toBe(true);
    expect(holds({ field: "path", op: "is", values: ["/admin/"] }, { path: "/admin" })).toBe(true);
    expect(holds({ field: "path", op: "is", values: ["/admin"] }, { path: "/admin/x" })).toBe(false);
    expect(holds({ field: "path", op: "is_not", values: ["/admin"] }, { path: "/admin/" })).toBe(false);
    expect(holds({ field: "path", op: "is", values: ["/"] }, { path: "/" })).toBe(true);
    expect(holds({ field: "path", op: "starts_with", values: ["/admin/"] }, { path: "/admin" })).toBe(false); // the others compare as written
  });

  it("matches a path as sent: exactly, by start, end or part, and case matters", () => {
    expect(holds({ field: "path", op: "is", values: ["/admin/users"] })).toBe(true);
    expect(holds({ field: "path", op: "is", values: ["/Admin/users"] })).toBe(false);
    expect(holds({ field: "path", op: "starts_with", values: ["/api", "/admin"] })).toBe(true);
    expect(holds({ field: "path", op: "starts_with", values: ["/api"] })).toBe(false);
    expect(holds({ field: "path", op: "ends_with", values: [".php", "/users"] })).toBe(true);
    expect(holds({ field: "path", op: "contains", values: ["min/us"] })).toBe(true);
    expect(holds({ field: "path", op: "is_not", values: ["/admin/users"] })).toBe(false);
  });

  it("matches a method, ignoring case", () => {
    expect(holds({ field: "method", op: "is", values: ["post", "PUT"] })).toBe(true);
    expect(holds({ field: "method", op: "is", values: ["GET"] })).toBe(false);
    expect(holds({ field: "method", op: "is_not", values: ["GET"] })).toBe(true);
  });

  it("matches a host exactly or by its end, ignoring case", () => {
    expect(holds({ field: "host", op: "is", values: ["Shop-Acme.1-2-3-4.sslip.io"] })).toBe(true);
    expect(holds({ field: "host", op: "ends_with", values: [".sslip.io"] })).toBe(true);
    expect(holds({ field: "host", op: "ends_with", values: [".example.com"] })).toBe(false);
  });

  it("matches a user agent by its start or part, ignoring case", () => {
    expect(holds({ field: "user_agent", op: "contains", values: ["firefox"] })).toBe(true);
    expect(holds({ field: "user_agent", op: "starts_with", values: ["mozilla/"] })).toBe(true);
    expect(holds({ field: "user_agent", op: "starts_with", values: ["curl"] })).toBe(false);
    expect(holds({ field: "user_agent", op: "is", values: ["curl/8"] }, { userAgent: "curl/8" })).toBe(true);
    expect(holds({ field: "user_agent", op: "is_not", values: ["curl/8"] }, { userAgent: "curl/8" })).toBe(false);
  });
});

describe("the rule matcher: a rule", () => {
  it("needs every condition to hold", () => {
    const r = rule([{ field: "method", op: "is", values: ["POST"] }, { field: "path", op: "starts_with", values: ["/admin"] }]);
    expect(r.matches(facts)).toBe(true);
    expect(r.matches({ ...facts, method: "GET" })).toBe(false);
    expect(r.matches({ ...facts, path: "/shop" })).toBe(false);
  });

  it("with no conditions matches every request", () => {
    expect(rule([]).matches(facts)).toBe(true);
  });
});

describe("the block list", () => {
  it("holds addresses and ranges, and says whether an address is on it", () => {
    const blocked = compileBlocks(["198.51.100.9", "203.0.113.0/24", "2001:db8::/32"]);
    expect(blocked("198.51.100.9")).toBe(true);
    expect(blocked("198.51.100.10")).toBe(false);
    expect(blocked("203.0.113.200")).toBe(true);
    expect(blocked("2001:db8::1")).toBe(true);
    expect(blocked("garbage")).toBe(false);
    expect(compileBlocks([])("203.0.113.7")).toBe(false);
  });
});
