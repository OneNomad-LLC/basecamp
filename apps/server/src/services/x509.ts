import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";

// A self-signed certificate for a database's TLS, made here because the Postgres image has no openssl and Node has no certificate maker.
// An ECDSA P-256 key and a bare X.509 v3 certificate (no extensions), valid ten years. A client that asks for TLS (`sslmode=require`) does not check it.

const OID_ECDSA_SHA256 = Buffer.from("2a8648ce3d040302", "hex");
const OID_COMMON_NAME = Buffer.from("550403", "hex");

const length = (n: number): number[] => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const tlv = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...length(body.length)]), body]);
};
const seq = (...p: Buffer[]) => tlv(0x30, ...p);
const utcTime = (d: Date) => tlv(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-T:]/g, "")}Z`));
const pem = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END ${label}-----\n`;

export interface SelfSigned { cert: string; key: string }

export function selfSignedCertificate(commonName: string, now = new Date()): SelfSigned {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const name = seq(tlv(0x31, seq(tlv(0x06, OID_COMMON_NAME), tlv(0x0c, Buffer.from(commonName)))));
  const serial = randomBytes(16);
  serial[0] = serial[0]! & 0x7f; // a positive INTEGER
  if (serial[0] === 0) serial[0] = 1; // and without a leading zero byte
  const until = new Date(now.getTime() + 10 * 365 * 24 * 3600 * 1000);
  const algorithm = seq(tlv(0x06, OID_ECDSA_SHA256));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), algorithm, name,
    seq(utcTime(now), utcTime(until)), name, publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = sign("sha256", tbs, createPrivateKey(privateKey.export({ type: "pkcs8", format: "pem" })));
  return {
    cert: pem("CERTIFICATE", seq(tbs, algorithm, tlv(0x03, Buffer.from([0]), signature))),
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
