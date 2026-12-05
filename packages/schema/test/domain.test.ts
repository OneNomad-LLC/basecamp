import { describe, expect, it } from "vitest";
import { addDomainInputSchema, domainProblem, hostnameSchema, redirectProblem, wwwPair } from "@onenomad/schema/entities/domain";

describe("a custom domain's name", () => {
  it.each(["shop.example.com", "a.b.c.example.co.uk", "xn--bcher-kva.example", "my-shop.example.com", "1.example.com"])("accepts %s", (name) => {
    expect(domainProblem(name)).toBeNull();
    expect(hostnameSchema.parse(name)).toBe(name);
  });

  it("lowercases, trims and drops one trailing dot", () => {
    expect(hostnameSchema.parse("  Shop.Example.COM. ")).toBe("shop.example.com");
  });

  it.each([
    ["*.example.com", /wildcard/i],
    ["localhost", /full name/],
    ["203.0.113.5", /IP address/],
    ["2001:db8::1", /full name/],
    ["bücher.example", /punycode/],
    ["-a.example.com", /dash/],
    ["a-.example.com", /dash/],
    ["a..example.com", /dash/],
    ["under_score.example.com", /lowercase letters/],
    [`${"a".repeat(64)}.example.com`, /1 to 63/],
    [`${"a.".repeat(130)}com`, /253/],
    ["web-app.1-2-3-4.sslip.io", /automatic addresses/],
    ["x.nip.io", /automatic addresses/],
  ])("refuses %s", (name, why) => {
    expect(domainProblem(name)).toMatch(why);
    expect(addDomainInputSchema.safeParse({ hostname: name }).success).toBe(false);
  });
});

describe("where a domain may redirect", () => {
  const rows = [
    { hostname: "example.com", redirectTo: null },
    { hostname: "www.example.com", redirectTo: "example.com" },
    { hostname: "old.example.com", redirectTo: "www.example.com" },
    { hostname: "docs.example.com", redirectTo: null },
  ];

  it("accepts a domain of the app that serves it", () => {
    expect(redirectProblem(rows, "docs.example.com", "example.com")).toBeNull();
    expect(redirectProblem(rows, "new.example.com", "docs.example.com")).toBeNull(); // a name not added yet (adding with a redirect)
  });

  it("refuses itself, a redirecting domain (no chains), and an unknown name or another app's, alike", () => {
    expect(redirectProblem(rows, "docs.example.com", "docs.example.com")).toMatch(/itself/);
    expect(redirectProblem(rows, "docs.example.com", "www.example.com")).toMatch(/redirects to example\.com itself/);
    expect(redirectProblem(rows, "docs.example.com", "elsewhere.test")).toMatch(/not a domain of this app/);
  });

  it("refuses to turn a domain others redirect to into a redirect, naming them", () => {
    expect(redirectProblem(rows, "example.com", "docs.example.com")).toMatch(/www\.example\.com redirects to example\.com/);
    expect(redirectProblem([...rows, { hostname: "a.example.com", redirectTo: "example.com" }], "example.com", "docs.example.com")).toMatch(/a\.example\.com, www\.example\.com redirect to/);
  });
});

describe("the www pair of a name", () => {
  it("finds the other half of an apex and of a www", () => {
    expect(wwwPair("example.com")).toEqual({ apex: "example.com", www: "www.example.com", added: "apex" });
    expect(wwwPair("www.example.com")).toEqual({ apex: "example.com", www: "www.example.com", added: "www" });
  });
  it("has none for any other subdomain", () => {
    expect(wwwPair("shop.example.com")).toBeNull();
    expect(wwwPair("www.shop.example.com")).toEqual({ apex: "shop.example.com", www: "www.shop.example.com", added: "www" });
  });
});
