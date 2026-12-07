import { describe, expect, it } from "vitest";
import { CODE_TTL_MS, cookieTtlMs, createCodeBook, deriveProtectionKey, fingerprintOf, safeReturnPath, signToken, verifyToken } from "./sign.ts";

const key = deriveProtectionKey(Buffer.alloc(32, 7));
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

describe("signed tokens", () => {
  it("round-trip, and refuse a changed payload, a changed signature, another key and an expired token", () => {
    const t = signToken(key, { t: "c", h: "a.test", e: NOW + 1000 });
    expect(verifyToken(key, t, NOW)).toMatchObject({ t: "c", h: "a.test" });
    const [body, sig] = t.split(".") as [string, string];
    const forged = Buffer.from(JSON.stringify({ t: "c", h: "b.test", e: NOW + 1000 })).toString("base64url");
    expect(verifyToken(key, `${forged}.${sig}`, NOW)).toBeNull();
    expect(verifyToken(key, `${body}.${sig.slice(0, -2)}xx`, NOW)).toBeNull();
    expect(verifyToken(deriveProtectionKey(Buffer.alloc(32, 8)), t, NOW)).toBeNull();
    expect(verifyToken(key, t, NOW + 1001)).toBeNull();
    expect(verifyToken(key, "garbage", NOW)).toBeNull();
    expect(verifyToken(key, "a.b.c", NOW)).toBeNull();
  });

  it("never mistakes a one-time code for a cookie (the kind is part of what is signed)", () => {
    const t = signToken(key, { t: "code", h: "a.test", e: NOW + 1000 });
    expect(verifyToken(key, t, NOW, "c")).toBeNull();
    expect(verifyToken(key, t, NOW, "code")).not.toBeNull();
  });
});

describe("one-time codes", () => {
  it("are good once, for the host they were made for, for a minute", () => {
    const codes = createCodeBook(key);
    const code = codes.issue({ host: "a.test", projectId: "prj_1", userId: "usr_1" }, NOW);
    expect(codes.redeem(code, "other.test", NOW)).toBeNull();
    expect(codes.redeem(code, "a.test", NOW + 1)).toMatchObject({ projectId: "prj_1", userId: "usr_1" });
    expect(codes.redeem(code, "a.test", NOW + 2)).toBeNull(); // used
    const late = codes.issue({ host: "a.test", projectId: "prj_1", userId: "usr_1" }, NOW);
    expect(codes.redeem(late, "a.test", NOW + CODE_TTL_MS + 1)).toBeNull();
  });

  it("forgets used codes once they have expired, so the book does not grow", () => {
    const codes = createCodeBook(key);
    for (let i = 0; i < 50; i++) codes.redeem(codes.issue({ host: "a.test", projectId: "p", userId: "u" }, NOW), "a.test", NOW);
    expect(codes.size()).toBe(50);
    codes.issue({ host: "a.test", projectId: "p", userId: "u" }, NOW + CODE_TTL_MS * 3);
    expect(codes.size()).toBeLessThan(5);
  });
});

describe("the cookie's fingerprint", () => {
  it("changes with the method and the password hash, so changing either signs everyone out", () => {
    const a = fingerprintOf(key, "password", "hash-1");
    expect(fingerprintOf(key, "password", "hash-1")).toBe(a);
    expect(fingerprintOf(key, "password", "hash-2")).not.toBe(a);
    expect(fingerprintOf(key, "signin", "hash-1")).not.toBe(a);
    expect(fingerprintOf(key, "signin", null)).toHaveLength(16);
  });
  it("lasts longer for a shared password than for a sign-in (a member's access can be taken away)", () => {
    expect(cookieTtlMs("password")).toBeGreaterThan(cookieTtlMs("signin"));
  });
});

describe("where a visitor is sent back to", () => {
  it("is a path on the same address, never another site", () => {
    expect(safeReturnPath("/docs?a=1#x")).toBe("/docs?a=1#x");
    expect(safeReturnPath("/")).toBe("/");
    for (const bad of ["//evil.test", "https://evil.test/", "/\\evil.test", "evil", "", undefined, "/a\nb", "/" + "a".repeat(3000)]) expect(safeReturnPath(bad)).toBe("/");
  });
});
