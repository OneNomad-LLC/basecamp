import { describe, expect, it } from "vitest";
import { addDomainInputSchema, domainProblem, hostnameSchema } from "@onenomad/schema/entities/domain";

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
