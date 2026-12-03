import { createHash } from "node:crypto";

/**
 * SHA-256 as hex, for secrets that carry 256 random bits (session cookies, API tokens, setup links, device codes). That much
 * randomness makes a fast hash enough, and the lookup an indexed equality on the hash. Never for passwords: those use argon2.
 */
export const hashSecret = (raw: string): string => createHash("sha256").update(raw).digest("hex");
