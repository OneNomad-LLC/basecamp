import { describe, expect, it } from "vitest";
import { ApiException } from "@nomad-deploy/schema/errors";
import { assertPasswordPolicy, hashPassword, verifyPassword } from "./password.ts";

describe("password hashing", () => {
  it("hashes with argon2id and verifies", async () => {
    const h = await hashPassword("correct horse battery");
    expect(h).toMatch(/^\$argon2id\$/);
    expect(h).not.toContain("correct horse");
    expect(await verifyPassword("correct horse battery", h)).toBe(true);
  });

  it("rejects a wrong password", async () => {
    const h = await hashPassword("correct horse battery");
    expect(await verifyPassword("correct horse batterz", h)).toBe(false);
  });

  it("returns false, not throws, for a malformed hash", async () => {
    for (const bad of ["", "not a hash", "$argon2id$garbage", "$argon2id$v=19$m=1,t=1,p=1$AAAA$AAAA"]) {
      expect(await verifyPassword("whatever password", bad)).toBe(false);
    }
  });

  it("salts each hash", async () => {
    expect(await hashPassword("same password here")).not.toBe(await hashPassword("same password here"));
  });
});

describe("password policy", () => {
  it("accepts length alone, with no composition rules", () => {
    expect(() => assertPasswordPolicy("aaaaaaaaaaaa")).not.toThrow();
  });

  it.each(["", "short", "a".repeat(11), "a".repeat(201)])("rejects %j with validation_failed and a hint", (pw) => {
    try {
      assertPasswordPolicy(pw);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ApiException);
      const err = (e as ApiException).error;
      expect(err.code).toBe("validation_failed");
      expect(err.hint).toContain("12");
    }
  });
});
