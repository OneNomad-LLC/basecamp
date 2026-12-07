import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signAppJwt } from "./jwt.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

describe("signAppJwt", () => {
  it("makes an RS256 token for the app that verifies with the public key", () => {
    const now = Date.UTC(2030, 0, 1);
    const [h, p, s] = signAppJwt(42, privateKey, now).split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: "42",
    });
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(createPublicKey(publicKey), Buffer.from(s, "base64url"));
    expect(ok).toBe(true);
  });

  it("does not verify against another key", () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
    const [h, p, s] = signAppJwt("7", privateKey).split(".") as [string, string, string];
    expect(createVerify("RSA-SHA256").update(`${h}.${p}`).verify(other, Buffer.from(s, "base64url"))).toBe(false);
  });
});
