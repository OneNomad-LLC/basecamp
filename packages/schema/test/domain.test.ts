import { describe, expect, it } from "vitest";
import { addDomainInputSchema, branchProblem, domainProblem, hostnameSchema, isWildcard, redirectProblem, wildcardOf, wwwPair } from "@onenomad/schema/entities/domain";

describe("a custom domain's name", () => {
  it.each(["shop.example.com", "*.example.com", "*.shop.example.co.uk", "a.b.c.example.co.uk", "xn--bcher-kva.example", "my-shop.example.com", "1.example.com"])("accepts %s", (name) => {
    expect(domainProblem(name)).toBeNull();
    expect(hostnameSchema.parse(name)).toBe(name);
  });

  it("lowercases, trims and drops one trailing dot", () => {
    expect(hostnameSchema.parse("  Shop.Example.COM. ")).toBe("shop.example.com");
  });

  it.each([
    ["*", /wildcard/i],
    ["a.*.example.com", /wildcard/i],
    ["*.*.example.com", /wildcard/i],
    ["*.com", /two parts/],
    ["*.sslip.io", /automatic addresses/],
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
    { hostname: "example.com", redirectTo: null, branch: null },
    { hostname: "www.example.com", redirectTo: "example.com", branch: null },
    { hostname: "old.example.com", redirectTo: "www.example.com", branch: null },
    { hostname: "docs.example.com", redirectTo: null, branch: null },
  ];

  it("accepts a domain of the app that serves it", () => {
    expect(redirectProblem(rows, "docs.example.com", "example.com", null)).toBeNull();
    expect(redirectProblem(rows, "new.example.com", "docs.example.com", null)).toBeNull(); // a name not added yet (adding with a redirect)
  });

  it("refuses itself, a redirecting domain (no chains), and an unknown name or another app's, alike", () => {
    expect(redirectProblem(rows, "docs.example.com", "docs.example.com", null)).toMatch(/itself/);
    expect(redirectProblem(rows, "docs.example.com", "www.example.com", null)).toMatch(/redirects to example\.com itself/);
    expect(redirectProblem(rows, "docs.example.com", "elsewhere.test", null)).toMatch(/not a domain of this app/);
  });

  it("refuses to turn a domain others redirect to into a redirect, naming them", () => {
    expect(redirectProblem(rows, "example.com", "docs.example.com", null)).toMatch(/www\.example\.com redirects to example\.com/);
    expect(redirectProblem([...rows, { hostname: "a.example.com", redirectTo: "example.com", branch: null }], "example.com", "docs.example.com", null)).toMatch(/a\.example\.com, www\.example\.com redirect to/);
  });
});

describe("a redirect stays inside one environment", () => {
  const rows = [
    { hostname: "beta.example.com", redirectTo: null, branch: "develop" },
    { hostname: "www.beta.example.com", redirectTo: "beta.example.com", branch: "develop" },
    { hostname: "example.com", redirectTo: null, branch: null },
  ];

  it("refuses a target of another environment, both ways", () => {
    expect(redirectProblem(rows, "old.example.com", "beta.example.com", null)).toMatch(/the develop preview and old\.example\.com for production/);
    expect(redirectProblem(rows, "old.example.com", "example.com", "develop")).toMatch(/production and old\.example\.com for the develop preview/);
  });
  it("accepts a target of the same branch", () => {
    expect(redirectProblem(rows, "old.example.com", "beta.example.com", "develop")).toBeNull();
  });
  it("refuses moving a domain away from the domains that redirect to it", () => {
    expect(branchProblem(rows, "beta.example.com", null)).toMatch(/www\.beta\.example\.com redirects to beta\.example\.com/);
    expect(branchProblem(rows, "beta.example.com", "develop")).toBeNull();
    expect(branchProblem(rows, "example.com", "main")).toBeNull();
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

describe("wildcards", () => {
  it("find the wildcard a name is under: one label below the base", () => {
    expect(isWildcard("*.example.com")).toBe(true);
    expect(isWildcard("shop.example.com")).toBe(false);
    expect(wildcardOf("shop.example.com")).toBe("*.example.com");
    expect(wildcardOf("a.b.example.com")).toBe("*.b.example.com");
    expect(wildcardOf("example.com")).toBeNull();
    expect(wildcardOf("*.example.com")).toBeNull();
  });

  it("can redirect but cannot be redirected to, and have no www pair", () => {
    const rows = [{ hostname: "example.com", redirectTo: null, branch: null }, { hostname: "*.example.com", redirectTo: null, branch: null }];
    expect(redirectProblem(rows, "*.example.com", "example.com", null)).toBeNull();
    expect(redirectProblem(rows, "shop.other.com", "*.example.com", null)).toMatch(/wildcard/);
    expect(wwwPair("*.example.com")).toBeNull();
  });
});
