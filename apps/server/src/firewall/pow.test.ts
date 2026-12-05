import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { challengePage, checkPass, hasLeadingZeroBits, issueChallenge, issuePass, PASS_COOKIE, POW_BITS, solverSource, verifySolution } from "./pow.ts";

const secret = "s".repeat(64);
const NOW = Date.UTC(2026, 11, 4, 12);

/** The solver exactly as the page runs it, loaded from its source. */
const page = new Function(`${solverSource}; return { bcSha256, bcSolve };`)() as {
  bcSha256: (bytes: Uint8Array) => Uint32Array;
  bcSolve: (token: string, bits: number, from: number, count: number) => number;
};
const solve = (token: string, bits = POW_BITS): number => {
  for (let from = 0; ; from += 50_000) { const n = page.bcSolve(token, bits, from, 50_000); if (n >= 0) return n; }
};

describe("leading zero bits", () => {
  it("counts bits from the first byte", () => {
    expect(hasLeadingZeroBits(Buffer.from([0x00, 0x7f]), 9)).toBe(true);
    expect(hasLeadingZeroBits(Buffer.from([0x00, 0x80]), 9)).toBe(false);
    expect(hasLeadingZeroBits(Buffer.from([0x0f]), 4)).toBe(true);
    expect(hasLeadingZeroBits(Buffer.from([0x1f]), 4)).toBe(false);
    expect(hasLeadingZeroBits(Buffer.from([0xff]), 0)).toBe(true);
  });
});

describe("the page's solver", () => {
  it("hashes like Node's SHA-256", () => {
    for (const text of ["", "abc", "x".repeat(55), "y".repeat(56), "z".repeat(64), "w".repeat(200)]) {
      const words = page.bcSha256(new TextEncoder().encode(text));
      const hex = [...words].map((w) => w.toString(16).padStart(8, "0")).join("");
      expect(hex).toBe(createHash("sha256").update(text).digest("hex"));
    }
  });

  it("finds a counter the server accepts", () => {
    const token = issueChallenge(secret, "app.example.com", NOW);
    const counter = solve(token);
    expect(verifySolution(secret, { token, counter: String(counter) }, "app.example.com", NOW + 1000)).toBe(true);
  });
});

describe("checking a solution", () => {
  const token = issueChallenge(secret, "app.example.com", NOW);
  const counter = String(solve(token));

  it("refuses a counter that is not a solution, a token for another host, a changed token, an old one, and one signed with another secret", () => {
    // Counter + 1 is a solution only by 1-in-2^17 chance; walk to one that is not.
    let wrong = Number(counter) + 1;
    while (hasLeadingZeroBits(createHash("sha256").update(`${token}:${wrong}`).digest(), POW_BITS)) wrong++;
    expect(verifySolution(secret, { token, counter: String(wrong) }, "app.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token, counter }, "other.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token: `${token}0`, counter }, "app.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token, counter }, "app.example.com", NOW + 6 * 60_000)).toBe(false);
    expect(verifySolution("t".repeat(64), { token, counter }, "app.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token, counter: "-1" }, "app.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token, counter: "1e3" }, "app.example.com", NOW)).toBe(false);
    expect(verifySolution(secret, { token: "nonsense", counter }, "app.example.com", NOW)).toBe(false);
  });
});

describe("a pass", () => {
  it("is good for an hour and for its project only", () => {
    const pass = issuePass(secret, "prj_a", NOW);
    expect(pass.expiresAt).toBe(NOW + 3_600_000);
    expect(checkPass(secret, "prj_a", pass.value, NOW + 3_599_000)).toBe(true);
    expect(checkPass(secret, "prj_a", pass.value, NOW + 3_600_001)).toBe(false);
    expect(checkPass(secret, "prj_b", pass.value, NOW)).toBe(false);
    expect(checkPass("t".repeat(64), "prj_a", pass.value, NOW)).toBe(false);
    expect(checkPass(secret, "prj_a", pass.value.replace(/^\d+/, "99999999999999"), NOW)).toBe(false);
    expect(checkPass(secret, "prj_a", undefined, NOW)).toBe(false);
    expect(checkPass(secret, "prj_a", "junk", NOW)).toBe(false);
  });
});

describe("the challenge page", () => {
  it("carries the token, runs the solver and posts to the reserved path, and says what to do without scripts", () => {
    const html = challengePage("tok.en");
    expect(html).toContain('data-token="tok.en"');
    expect(html).toContain("/_basecamp/firewall/verify");
    expect(html).toContain("bcSolve");
    expect(html).toContain("<noscript>");
    expect(PASS_COOKIE).toMatch(/^[a-z_]+$/);
  });
});
