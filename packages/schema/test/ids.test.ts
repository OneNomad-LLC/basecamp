import { describe, expect, test } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { idPrefixes, isId, newId } from "@nomad-deploy/schema/ids";

describe("newId", () => {
  test("carries its prefix and is lowercase and URL-safe", () => {
    const id = newId("dep");
    expect(id).toMatch(/^dep_[0-9a-z]{26}$/);
    expect(encodeURIComponent(id)).toBe(id);
  });

  test("never repeats", () => {
    const ids = new Set(Array.from({ length: 50_000 }, () => newId("app")));
    expect(ids.size).toBe(50_000);
  });

  test("every entity has a distinct prefix", () => {
    const values = Object.values(idPrefixes);
    expect(new Set(values).size).toBe(values.length);
    for (const p of values) expect(isId(newId(p), p)).toBe(true);
  });
});

describe("isId", () => {
  test("accepts its own prefix only", () => {
    const id = newId("app");
    expect(isId(id, "app")).toBe(true);
    expect(isId(id, "dep")).toBe(false);
  });

  test("rejects malformed values", () => {
    const body = "a".repeat(26);
    const bad = [
      undefined,
      42,
      "",
      "app_",
      `app_${body}x`,
      `app_${body.slice(1)}`,
      `app-${body}`,
      `app_${body.toUpperCase()}`,
      `app_${"i".repeat(26)}`,
      ` app_${body}`,
    ];
    for (const value of bad) expect(isId(value, "app")).toBe(false);
    expect(isId(`app_${body}`, "app")).toBe(true);
  });
});

test("brand constants are present", () => {
  expect(brand.cliCommand).toBe("nd");
  expect(brand.tokenPrefix.length).toBeGreaterThan(0);
});
