import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GEO_CREDIT } from "@onenomad/schema/geo";
import { countryDb } from "../../test/mmdb.ts";
import { openCountryLookup } from "./country.ts";

const dir = mkdtempSync(join(tmpdir(), "nd-geo-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fixture = join(dir, "fixture.mmdb");
writeFileSync(fixture, countryDb({ "8.8.8.0/24": "US", "81.2.69.0/24": "GB", "185.15.0.0/16": "NL", "1.0.0.0/8": "AU" }));

describe("the country lookup", () => {
  const lookup = openCountryLookup(fixture);

  it("answers the ISO code of the range an address is in", () => {
    expect(lookup("8.8.8.8")).toBe("US");
    expect(lookup("81.2.69.142")).toBe("GB");
    expect(lookup("185.15.59.224")).toBe("NL");
    expect(lookup("1.1.1.1")).toBe("AU");
  });

  it("answers null for an address outside every range, a private one, and something that is not an address", () => {
    expect(lookup("9.9.9.9")).toBeNull();
    expect(lookup("10.0.0.1")).toBeNull();
    expect(lookup("")).toBeNull();
    expect(lookup("not-an-address")).toBeNull();
  });

  it("answers null (not an error) when an address is IPv6 and the file holds only IPv4, or when the file is missing", () => {
    expect(lookup("2001:db8::1")).toBeNull();
    expect(openCountryLookup(join(dir, "missing.mmdb"))("8.8.8.8")).toBeNull();
  });

  it("answers null when the file is not a country database", () => {
    const junk = join(dir, "junk.mmdb");
    writeFileSync(junk, "not a database");
    expect(openCountryLookup(junk)("8.8.8.8")).toBeNull();
  });
});

// The real DB-IP file is 8 MB and is not in the repository: point CAMP_GEO_DB at it (the image has it) to check known addresses against it.
describe.skipIf(!process.env["CAMP_GEO_DB"])("the real DB-IP Lite file", () => {
  it("knows well-known addresses", () => {
    const lookup = openCountryLookup(process.env["CAMP_GEO_DB"]!);
    expect(lookup("8.8.8.8")).toBe("US");
    expect(lookup("1.1.1.1")).toBe("AU");
    expect(lookup("81.2.69.142")).toBe("GB");
    expect(lookup("185.15.59.224")).toBe("NL");
    expect(lookup("10.0.0.1")).toBeNull();
  });
});

it("carries the credit CC BY 4.0 asks for", () => {
  expect(GEO_CREDIT).toMatchObject({ text: "IP geolocation by DB-IP", url: "https://db-ip.com", licence: "CC BY 4.0" });
});
