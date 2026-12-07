import { describe, expect, it } from "vitest";
import { domainDnsAction } from "./domain-dns.ts";

const managed = (records: number) => ({ zone: "example.com", provider: "porkbun" as const, connection: "porkbun", records });

describe("what a domain's card offers for its DNS", () => {
  it("offers Apply Changes for a pending domain in a managed zone that has no record of Basecamp's yet", () => {
    expect(domainDnsAction({ status: "pending", misconfiguredSince: null, dns: managed(0) })).toBe("apply");
  });

  it("waits, rather than offering it again, once Basecamp has made the record and DNS is catching up", () => {
    expect(domainDnsAction({ status: "pending", misconfiguredSince: null, dns: managed(1) })).toBe("waiting");
  });

  it("offers it for a verified domain whose DNS no longer points here, and nothing for one that does", () => {
    expect(domainDnsAction({ status: "verified", misconfiguredSince: "2026-12-07T05:00:00.000Z", dns: managed(1) })).toBe("apply");
    expect(domainDnsAction({ status: "verified", misconfiguredSince: null, dns: managed(1) })).toBeNull();
  });

  it("offers nothing when the zone is not managed here: the record is made by hand", () => {
    expect(domainDnsAction({ status: "pending", misconfiguredSince: null, dns: null })).toBeNull();
  });
});
