import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ProtectionMethod } from "@onenomad/schema/entities/protection";

// Deployment protection's tokens (task 10.2): the one-time code the dashboard's address hands to an app's address after a sign-in, and the cookie that address then keeps.
// Both are `<base64url JSON>.<base64url HMAC-SHA256>` under a key derived from the install's encryption key, so they survive a restart and no table holds them.
// The kind (`t`) is inside what is signed, so a code cannot be used as a cookie. Nothing here is ever logged.

export const COOKIE_NAME = "__basecamp_protection";
export const CODE_TTL_MS = 60_000;
const HOUR = 3_600_000;
/** A sign-in is not looked at again until the cookie ends, so it is short (a member who is removed is out within the day); a shared password is typed rarely by design. */
export const cookieTtlMs = (method: ProtectionMethod): number => (method === "password" ? 7 * 24 * HOUR : 12 * HOUR);

export const deriveProtectionKey = (key: Buffer): Buffer => createHmac("sha256", key).update("deployment-protection").digest();

const mac = (key: Buffer, body: string): string => createHmac("sha256", key).update(body).digest("base64url");

export function signToken(key: Buffer, payload: { t: string; e: number } & Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${mac(key, body)}`;
}

/** The payload of a token that this key signed and that has not expired (and, if `kind` is given, is of that kind); null for anything else. */
export function verifyToken<T extends Record<string, unknown> = Record<string, unknown>>(key: Buffer, token: string, now: number, kind?: string): ({ t: string; e: number } & T) | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts as [string, string];
  const want = Buffer.from(mac(key, body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { t?: unknown; e?: unknown };
    if (typeof p.t !== "string" || typeof p.e !== "number" || p.e < now) return null;
    if (kind !== undefined && p.t !== kind) return null;
    return p as { t: string; e: number } & T;
  } catch {
    return null;
  }
}

/** What a cookie proves: this project's protection, in the shape it had when the visitor got in. Changing the method or the password changes it. */
export const fingerprintOf = (key: Buffer, method: string, passwordHash: string | null): string => createHmac("sha256", key).update(`${method}|${passwordHash ?? ""}`).digest("hex").slice(0, 16);

export interface CodeSubject { host: string; projectId: string; userId: string }

/**
 * One-time codes. A code is signed (so it cannot be made up) and its nonce is remembered once used (so it cannot be used twice); a used nonce is forgotten when the
 * code would have expired anyway. shortcut: the book is in this process's memory, which is right for one server and resets on a restart (a code is a minute long, so
 * only a code in flight is lost); upgrade when the server runs as several processes.
 */
export function createCodeBook(key: Buffer) {
  const used = new Map<string, number>();
  const sweep = (now: number) => { for (const [n, until] of used) if (until < now) used.delete(n); };
  return {
    issue(s: CodeSubject, now: number): string {
      sweep(now);
      return signToken(key, { t: "code", h: s.host, p: s.projectId, u: s.userId, n: randomBytes(12).toString("base64url"), e: now + CODE_TTL_MS });
    },
    /** The subject, once, when the code is good for this host; null otherwise (a bad, expired, used or another host's code are the same to the caller). */
    redeem(code: string, host: string, now: number): { projectId: string; userId: string } | null {
      sweep(now);
      const p = verifyToken<{ h: string; p: string; u: string; n: string }>(key, code, now, "code");
      if (!p || p.h !== host || used.has(p.n)) return null;
      used.set(p.n, p.e);
      return { projectId: p.p, userId: p.u };
    },
    size: () => used.size,
  };
}

/** Where a visitor goes after getting in: a path on the same address (a `//` or `\` start would be another site), else the front page. */
export function safeReturnPath(raw: string | undefined): string {
  if (!raw || raw.length > 2000 || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  for (const ch of raw) { const c = ch.charCodeAt(0); if (ch === "\\" || c < 32 || c === 127) return "/"; }
  return raw;
}

export type CodeBook = ReturnType<typeof createCodeBook>;
