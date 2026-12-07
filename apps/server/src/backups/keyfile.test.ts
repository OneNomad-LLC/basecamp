import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encryptKey, isEnvelope, keyCheck, keyToText, readKeyInput } from "./keyfile.ts";

// The three forms the install key is kept in: the file, its base64 text, and the passphrase-locked copy. Throwaway keys only.
const key = randomBytes(32);
const pass = "correct horse battery staple";

describe("the key in the forms a person keeps it", () => {
  it("reads the raw file and its base64 text back to the same key", () => {
    expect(readKeyInput(key).equals(key)).toBe(true);
    expect(readKeyInput(Buffer.from(keyToText(key))).equals(key)).toBe(true);
    expect(readKeyInput(Buffer.from(`  ${keyToText(key)}\n\n`)).equals(key)).toBe(true);
  });

  it("refuses text that is not a key", () => {
    expect(() => readKeyInput(Buffer.from("hello there"))).toThrow(/not a key file/);
    expect(() => readKeyInput(Buffer.from(randomBytes(20).toString("base64")))).toThrow(/not a key file/);
  });

  it("locks the key under a passphrase and opens it with the same one, only", () => {
    const copy = encryptKey(key, pass);
    expect(isEnvelope(Buffer.from(copy))).toBe(true);
    expect(copy).not.toContain(key.toString("base64"));
    expect(readKeyInput(Buffer.from(copy), pass).equals(key)).toBe(true);
    expect(() => readKeyInput(Buffer.from(copy), "another passphrase!")).toThrow(/does not open/);
    expect(() => readKeyInput(Buffer.from(copy))).toThrow(/passphrase/);
  });

  it("makes a different copy each time (fresh salt and nonce) and refuses a short passphrase", () => {
    expect(encryptKey(key, pass)).not.toBe(encryptKey(key, pass));
    expect(() => encryptKey(key, "short")).toThrow(/at least 12/);
  });

  it("does not accept a copy that asks for unbounded work, and notices damage", () => {
    const e = JSON.parse(encryptKey(key, pass)) as Record<string, unknown>;
    expect(() => readKeyInput(Buffer.from(JSON.stringify({ ...e, N: 2 ** 30 })), pass)).toThrow(/settings this server does not accept/);
    const data = Buffer.from(e.data as string, "base64");
    data[0] = data[0]! ^ 1;
    expect(() => readKeyInput(Buffer.from(JSON.stringify({ ...e, data: data.toString("base64") })), pass)).toThrow(/does not open/);
  });

  it("tags a key without giving it away: the same key the same tag, another key another", () => {
    expect(keyCheck(key)).toBe(keyCheck(Buffer.from(key)));
    expect(keyCheck(key)).not.toBe(keyCheck(randomBytes(32)));
    expect(keyCheck(key)).toMatch(/^[0-9a-f]{32}$/);
    expect(key.toString("hex")).not.toContain(keyCheck(key));
  });
});
