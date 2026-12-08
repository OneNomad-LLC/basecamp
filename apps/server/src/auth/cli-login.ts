import { randomBytes, randomInt } from "node:crypto";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { TokenScope } from "@onenomad/schema/entities/token";
import { hashSecret } from "./hash.ts";

// Pending `camp login` requests (device-style flow), kept in memory.
// shortcut: lost on restart and not shared between processes, so a login in flight when the server restarts
// must be started again (the CLI says so). Move to a table (owned by task 1.6) when there is more than one
// server process, or when restarts during a 10 minute login window matter.

export const CLI_LOGIN_LIFETIME_MS = 10 * 60 * 1000;
export const CLI_LOGIN_POLL_INTERVAL_SECONDS = 5;
/** A poll may arrive a little early (timers drift); anything faster than this gap is refused. */
export const CLI_LOGIN_MIN_POLL_GAP_MS = 4_000;
/** Hard cap on requests held at once, so unauthenticated starts cannot grow memory without bound. */
export const CLI_LOGIN_MAX_PENDING = 500;

// 20 letters with no vowels (no accidental words) and nothing easily misread: 20^8 is about 2.6e10.
const ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;


/** "bcdf ghjk" and "BCDF-GHJK" are the same code. Returns null when the text cannot be a code. */
export function normaliseUserCode(text: string): string | null {
  const letters = text.toUpperCase().replace(/[\s-]/g, "");
  if (letters.length !== USER_CODE_LENGTH || [...letters].some((c) => !ALPHABET.includes(c))) return null;
  return letters;
}
export const formatUserCode = (letters: string) => `${letters.slice(0, 4)}-${letters.slice(4)}`;

interface Entry {
  requestId: string;
  deviceHash: string;
  userCode: string;
  clientName: string;
  /** Who asked, so the person approving can tell their own terminal from someone else's. */
  requestedFrom: string;
  requestedAt: number;
  expiresAt: number;
  lastPolledAt: number;
  state:
    | { kind: "pending" }
    | { kind: "approved"; userId: string; organisationId: string; isOwner: boolean; scopes: TokenScope[] }
    | { kind: "denied" };
}

export interface Grant { requestId: string; clientName: string; userId: string; organisationId: string; isOwner: boolean; scopes: TokenScope[] }
export type PollResult =
  | { status: "pending" | "denied" | "expired" }
  | { status: "approved"; grant: Grant };

export function createCliLoginStore() {
  const byDevice = new Map<string, Entry>(); // key: hash of the device code. The code itself is never stored.
  const byUserCode = new Map<string, Entry>();

  const drop = (e: Entry) => { byDevice.delete(e.deviceHash); byUserCode.delete(e.userCode); };
  const sweep = (now: number) => { for (const e of byDevice.values()) if (e.expiresAt <= now) drop(e); };

  return {
    start(clientName: string, now: Date, requestedFrom: string) {
      const t = now.getTime();
      sweep(t);
      if (byDevice.size >= CLI_LOGIN_MAX_PENDING) {
        throw new ApiException(apiError("rate_limited", { retryAfterSeconds: 60 }, {
          message: "Too many logins are waiting for approval on this server.",
          hint: "Wait a minute, then run the login again.",
        }));
      }
      let userCode: string;
      do { userCode = Array.from({ length: USER_CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join(""); }
      while (byUserCode.has(userCode));
      const deviceCode = randomBytes(32).toString("base64url");
      const entry: Entry = {
        requestId: `clilogin_${randomBytes(6).toString("hex")}`, deviceHash: hashSecret(deviceCode), userCode, clientName, requestedFrom, requestedAt: t,
        expiresAt: t + CLI_LOGIN_LIFETIME_MS, lastPolledAt: 0, state: { kind: "pending" },
      };
      byDevice.set(entry.deviceHash, entry);
      byUserCode.set(userCode, entry);
      return { deviceCode, userCode: formatUserCode(userCode), expiresAt: new Date(entry.expiresAt) };
    },

    /** What a pending request says about itself, or null when no pending request has this code. Changes nothing. */
    peek(text: string, now: Date): { clientName: string; requestedFrom: string; requestedAt: Date; expiresAt: Date } | null {
      sweep(now.getTime());
      const code = normaliseUserCode(text);
      const e = code ? byUserCode.get(code) : undefined;
      return e && e.state.kind === "pending" ? { clientName: e.clientName, requestedFrom: e.requestedFrom, requestedAt: new Date(e.requestedAt), expiresAt: new Date(e.expiresAt) } : null;
    },

    /** Null when no pending request has this code (unknown, expired, or already decided). */
    decide(
      text: string, now: Date,
      by: { userId: string; organisationId: string; isOwner: boolean },
      choice: { deny: true } | { deny: false; scopes: TokenScope[] },
    ): { requestId: string; clientName: string } | null {
      sweep(now.getTime());
      const code = normaliseUserCode(text);
      const e = code ? byUserCode.get(code) : undefined;
      if (!e || e.state.kind !== "pending") return null;
      e.state = choice.deny
        ? { kind: "denied" }
        : { kind: "approved", userId: by.userId, organisationId: by.organisationId, isOwner: by.isOwner, scopes: choice.scopes };
      return { requestId: e.requestId, clientName: e.clientName };
    },

    /** The device code is the secret: unknown, expired and already-collected all read as "expired". */
    poll(deviceCode: string, now: Date): PollResult {
      const t = now.getTime();
      sweep(t);
      const e = byDevice.get(hashSecret(deviceCode));
      if (!e) return { status: "expired" };
      if (t - e.lastPolledAt < CLI_LOGIN_MIN_POLL_GAP_MS) {
        const retryAfterSeconds = Math.max(1, Math.ceil((CLI_LOGIN_MIN_POLL_GAP_MS - (t - e.lastPolledAt)) / 1000));
        throw new ApiException(apiError("rate_limited", { retryAfterSeconds }, {
          message: "The login was polled too fast.",
          hint: `Wait ${CLI_LOGIN_POLL_INTERVAL_SECONDS} seconds between polls.`,
        }));
      }
      e.lastPolledAt = t;
      if (e.state.kind === "pending") return { status: "pending" };
      drop(e); // synchronous, so two polls at once cannot both collect the grant
      if (e.state.kind === "denied") return { status: "denied" };
      const { userId, organisationId, isOwner, scopes } = e.state;
      return { status: "approved", grant: { requestId: e.requestId, clientName: e.clientName, userId, organisationId, isOwner, scopes } };
    },

    size: () => byDevice.size,
  };
}
export type CliLoginStore = ReturnType<typeof createCliLoginStore>;
