import { hash, verify } from "@node-rs/argon2";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@nomad-deploy/schema/routes/auth";

export { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH };

// Argon2id with the OWASP Password Storage Cheat Sheet's first-listed minimum:
// m=19456 KiB (19 MiB), t=2 iterations, p=1. @node-rs/argon2 defaults to Argon2id, and the
// salt (16 random bytes) and parameters are embedded in the hash string, so they can be raised later.
const ARGON2_OPTIONS = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

// NIST SP 800-63B: length matters, composition rules do not. The upper bound stops a huge
// body being fed to the hasher.

/** Throws a validation_failed ApiException when the password is too short or too long. */
export function assertPasswordPolicy(plain: string): void {
  const length = [...plain].length;
  if (length >= PASSWORD_MIN_LENGTH && length <= PASSWORD_MAX_LENGTH) return;
  throw new ApiException(apiError("validation_failed", { reason: "password_policy", field: "password" }, {
    message: `The password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long.`,
    hint: `Choose a password of at least ${PASSWORD_MIN_LENGTH} characters. A few random words joined together works well. No other rules apply.`,
  }));
}

export function hashPassword(plain: string): Promise<string> {
  return hash(plain, ARGON2_OPTIONS);
}

/** False for a wrong password and for a malformed hash. The comparison is inside argon2. */
export async function verifyPassword(plain: string, passwordHash: string): Promise<boolean> {
  try {
    return await verify(passwordHash, plain);
  } catch {
    return false;
  }
}
