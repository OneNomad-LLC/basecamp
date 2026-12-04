import { createCipheriv, createDecipheriv, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const KEY_BYTES = 32; // crypto.ts's size, not exported there

// The install key file in a form a person can keep (task 6.6). The key is in no backup: it is what makes the stored secrets (variables, database passwords, the
// off-server secret) readable, so a backup next to it would be one theft. Three forms:
//   - the file itself (32 raw bytes), as the server reads it;
//   - base64 text of it, what `camp-admin key export` prints (a terminal and a password manager cannot hold raw bytes);
//   - an envelope: the same 32 bytes under a passphrase (scrypt, then AES-256-GCM), the one form that may sit beside the backups, only when the owner turns that on.
// `keyCheck` is a tag of the key (HMAC of a fixed text, not the key): a backup's manifest carries it so a restore can refuse a wrong key before it changes anything.

export const ENVELOPE_NAME = "key/secret.key.enc";
export const MIN_PASSPHRASE = 12;
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export const keyCheck = (key: Buffer): string => createHmac("sha256", key).update("nomad-key-check").digest("hex").slice(0, 32);

export const keyToText = (key: Buffer): string => `${key.toString("base64")}\n`;

interface Envelope { nomadKey: 1; kdf: "scrypt"; N: number; r: number; p: number; salt: string; nonce: string; data: string; tag: string }

const b64 = (b: Buffer) => b.toString("base64");

export function encryptKey(key: Buffer, passphrase: string): string {
  if (passphrase.length < MIN_PASSPHRASE) throw new Error(`The passphrase must be at least ${MIN_PASSPHRASE} characters.`);
  const salt = randomBytes(16), nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32, SCRYPT), nonce);
  const data = Buffer.concat([c.update(key), c.final()]);
  const e: Envelope = { nomadKey: 1, kdf: "scrypt", N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: b64(salt), nonce: b64(nonce), data: b64(data), tag: b64(c.getAuthTag()) };
  return `${JSON.stringify(e)}\n`;
}

const asEnvelope = (text: string): Envelope | null => {
  try { const e = JSON.parse(text) as Envelope; return e.nomadKey === 1 ? e : null; } catch { return null; }
};

export const isEnvelope = (file: Buffer): boolean => file.length > KEY_BYTES && asEnvelope(file.toString("utf8")) !== null;

function decryptEnvelope(e: Envelope, passphrase: string): Buffer {
  // The cost parameters come from the file: bounded so a hostile file cannot ask for gigabytes.
  if (e.kdf !== "scrypt" || e.N > 2 ** 17 || e.r > 16 || e.p > 4) throw new Error("This key copy uses settings this server does not accept.");
  const from = (s: string) => Buffer.from(s, "base64");
  try {
    const d = createDecipheriv("aes-256-gcm", scryptSync(passphrase, from(e.salt), 32, { N: e.N, r: e.r, p: e.p, maxmem: 256 * 1024 * 1024 }), from(e.nonce));
    d.setAuthTag(from(e.tag));
    return Buffer.concat([d.update(from(e.data)), d.final()]);
  } catch {
    throw new Error("The passphrase does not open this key copy (or the copy is damaged).");
  }
}

/** The key out of whatever the owner kept: the raw file, its base64 text, or the passphrase envelope (which needs `passphrase`). */
export function readKeyInput(file: Buffer, passphrase?: string): Buffer {
  if (file.length === KEY_BYTES) return file;
  const text = file.toString("utf8").trim();
  const env = asEnvelope(text);
  if (env) {
    if (!passphrase) throw new Error("This is the passphrase-protected key copy: give its passphrase (--passphrase-stdin).");
    const key = decryptEnvelope(env, passphrase);
    if (key.length !== KEY_BYTES) throw new Error("The key copy holds something that is not a key.");
    return key;
  }
  const raw = Buffer.from(text, "base64");
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(text) && raw.length === KEY_BYTES) return raw;
  throw new Error(`This is not a key file: expected ${KEY_BYTES} bytes, the base64 text of them, or a passphrase-protected copy.`);
}

export const sameKey = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);
