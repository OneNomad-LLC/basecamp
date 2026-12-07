import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, codeAtStep, matchStep, newRecoveryCodes, newTotpSecret, normaliseRecoveryCode, otpauthUri, stepAt } from "./totp.ts";

// RFC 4226 appendix D and RFC 6238 appendix B use the ASCII secret "12345678901234567890" (SHA-1). RFC 6238's codes have 8 digits;
// ours have 6, which are the last 6 of those.
const SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("base32", () => {
  it("matches the RFC 4648 vectors and round-trips", () => {
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("MZXW6YTBOI").toString()).toBe("foobar");
    expect(SECRET).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/); // 20 bytes
    expect(base32Encode(base32Decode(s))).toBe(s);
  });
  it("rejects what is not base32", () => { expect(() => base32Decode("not base32!")).toThrow(); });
});

describe("codes", () => {
  it("match the RFC 4226 test values (counters 0 to 9)", () => {
    const expected = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];
    expected.forEach((code, counter) => expect(codeAtStep(SECRET, counter)).toBe(code));
  });

  it("match the RFC 6238 SHA-1 test values at their times", () => {
    const vectors: [number, string][] = [[59, "287082"], [1111111109, "081804"], [1111111111, "050471"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]];
    for (const [seconds, code] of vectors) {
      const now = new Date(seconds * 1000);
      expect(codeAtStep(SECRET, stepAt(now)), `T=${seconds}`).toBe(code);
      expect(matchStep(SECRET, code, now)).toBe(stepAt(now));
    }
  });

  it("accepts one step either side and no more", () => {
    const now = new Date(1111111111 * 1000);
    const step = stepAt(now);
    expect(matchStep(SECRET, codeAtStep(SECRET, step - 1), now)).toBe(step - 1);
    expect(matchStep(SECRET, codeAtStep(SECRET, step + 1), now)).toBe(step + 1);
    expect(matchStep(SECRET, codeAtStep(SECRET, step - 2), now)).toBeNull();
    expect(matchStep(SECRET, codeAtStep(SECRET, step + 2), now)).toBeNull();
  });

  it("refuses anything that is not 6 digits", () => {
    const now = new Date(59_000);
    for (const bad of ["", "28708", "2870822", "28708a", " 287082"]) expect(matchStep(SECRET, bad, now)).toBeNull();
  });
});

describe("otpauth address", () => {
  it("carries the label, secret and issuer, escaped", () => {
    expect(otpauthUri({ secret: "ABC234", issuer: "Nomad Basecamp", account: "a+b@example.test" }))
      .toBe("otpauth://totp/Nomad%20Basecamp:a%2Bb%40example.test?secret=ABC234&issuer=Nomad%20Basecamp");
  });
});

describe("recovery codes", () => {
  it("makes 10 distinct codes shaped xxxxx-xxxxx", () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
  });
  it("compares ignoring case, dashes and spaces", () => {
    expect(normaliseRecoveryCode(" ABCDE-fghjk ")).toBe("abcdefghjk");
  });
});
