import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, copyFileSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";

// Secrets at rest: AES-256-GCM with a fresh nonce per value. Stored form, one string:
//   v1:<nonce>:<ciphertext>:<tag>   (each part base64url)
// The "v1" marker lets the scheme change later without guessing what a stored value is.
// The key is 32 random bytes in a file outside the database.

const VERSION = "v1";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// Messages never include the plaintext, the key or the stored value.
const fail = (message: string, hint: string) => new ApiException(apiError("internal", undefined, { message, hint }));

const keyHint = (path: string) =>
  `Restore the key file from your backup to ${path}. Without that file the stored secrets cannot be read, and a new key cannot recover them.`;

export function loadOrCreateKey(path: string): Buffer {
  mkdirSync(dirname(path), { recursive: true });
  // Written whole to a file of its own, then linked to its name: a crash cannot leave an empty or short key under the real
  // name (which the next start would refuse), and linking fails if the file exists, so an existing key is never replaced, even in a race.
  const aside = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(aside, randomBytes(KEY_BYTES), { flag: "wx", mode: 0o600 }); // mode is ignored on Windows
    try {
      linkSync(aside, path);
    } catch (e) {
      // A file system with no hard links: copy instead (still refuses to replace a file, but a crash could leave it short).
      if (!["EPERM", "ENOTSUP", "ENOSYS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      copyFileSync(aside, path, constants.COPYFILE_EXCL);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
      throw fail(
        `The encryption key file at ${path} could not be created.`,
        `Check that the server can write to that folder. ${keyHint(path)}`,
      );
    }
  } finally {
    rmSync(aside, { force: true });
  }
  let key: Buffer;
  try {
    key = readFileSync(path);
  } catch {
    throw fail(`The encryption key file at ${path} could not be read.`, keyHint(path));
  }
  if (key.length !== KEY_BYTES) {
    throw fail(`The encryption key file at ${path} is not a valid ${KEY_BYTES}-byte key.`, keyHint(path));
  }
  return key;
}

export function encrypt(plaintext: string, key: Buffer): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const b64 = (b: Buffer) => b.toString("base64url");
  return [VERSION, b64(nonce), b64(ciphertext), b64(cipher.getAuthTag())].join(":");
}

export function decrypt(stored: string, key: Buffer): string {
  const parts = stored.split(":");
  if (parts[0] !== VERSION) {
    throw fail("A stored secret uses an encryption format this server does not know.", "Upgrade the server to the version that wrote it.");
  }
  const [, nonce, ciphertext, tag] = parts.map((p) => Buffer.from(p, "base64url"));
  if (parts.length !== 4 || nonce?.length !== NONCE_BYTES || tag?.length !== TAG_BYTES || !ciphertext) {
    throw fail("A stored secret is malformed.", "The stored value was damaged. Set the secret again.");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw fail(
      "A stored secret could not be decrypted. It was changed, or the encryption key is not the one that encrypted it.",
      "Check that the key file is the original one from your backup. If the value is damaged, set the secret again.",
    );
  }
}
