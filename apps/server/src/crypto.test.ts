import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decrypt, encrypt, loadOrCreateKey } from "./crypto.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nd-crypto-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const errorText = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    const err = (e as { error: { message: string; hint: string } }).error;
    return `${err.message} ${err.hint}`;
  }
  throw new Error("did not throw");
};

describe("encrypt and decrypt", () => {
  const key = randomBytes(32);

  it.each(["hunter2", "", "pässwörd 日本語 🔐"])("round-trips %j", (value) => {
    expect(decrypt(encrypt(value, key), key)).toBe(value);
  });

  it("gives a different stored value each time", () => {
    expect(encrypt("same", key)).not.toBe(encrypt("same", key));
  });

  it("carries a version marker and does not contain the plaintext", () => {
    const stored = encrypt("super-secret", key);
    expect(stored.startsWith("v1:")).toBe(true);
    expect(stored).not.toContain("super-secret");
  });

  it("detects tampering with the ciphertext, the tag and the nonce", () => {
    const [v, nonce, ct, tag] = encrypt("top secret", key).split(":");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    const bad = [`${v}:${nonce}:${flip(ct!)}:${tag}`, `${v}:${nonce}:${ct}:${flip(tag!)}`, `${v}:${flip(nonce!)}:${ct}:${tag}`];
    for (const stored of bad) expect(() => decrypt(stored, key)).toThrow();
  });

  it("rejects a wrong key without leaking anything", () => {
    const stored = encrypt("top secret", key);
    const text = errorText(() => decrypt(stored, randomBytes(32)));
    expect(text).toMatch(/could not be decrypted/);
    expect(text).not.toContain("top secret");
    expect(text).not.toContain(stored);
    expect(text).not.toContain(key.toString("hex"));
  });

  it("rejects an unknown version and malformed values", () => {
    const stored = encrypt("x", key);
    expect(errorText(() => decrypt(stored.replace(/^v1/, "v2"), key))).toMatch(/format/);
    expect(() => decrypt("garbage", key)).toThrow();
    expect(() => decrypt("v1:a:b", key)).toThrow();
  });
});

describe("loadOrCreateKey", () => {
  it("creates a 32-byte key once and reuses it", () => {
    const path = join(dir, "sub", "secret.key");
    const first = loadOrCreateKey(path);
    expect(first).toHaveLength(32);
    expect(loadOrCreateKey(path).equals(first)).toBe(true);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("leaves only the key file behind: it is written aside and moved into place, never created empty", () => {
    const path = join(dir, "secret.key");
    loadOrCreateKey(path);
    loadOrCreateKey(path);
    expect(readdirSync(dir)).toEqual(["secret.key"]);
  });

  it("never overwrites an existing key", () => {
    const path = join(dir, "secret.key");
    const existing = randomBytes(32);
    writeFileSync(path, existing);
    expect(loadOrCreateKey(path).equals(existing)).toBe(true);
    expect(readFileSync(path).equals(existing)).toBe(true);
  });

  it("refuses a key file of the wrong size, says where it is and what is lost, and leaves it alone", () => {
    const path = join(dir, "secret.key");
    writeFileSync(path, "short");
    const text = errorText(() => loadOrCreateKey(path));
    expect(text).toContain(path);
    expect(text).toMatch(/backup/);
    expect(readFileSync(path, "utf8")).toBe("short");
  });

  it("gives an actionable error when the path cannot be read", () => {
    const text = errorText(() => loadOrCreateKey(dir)); // a directory, not a file
    expect(text).toContain(dir);
    expect(text).toMatch(/backup/);
  });
});
