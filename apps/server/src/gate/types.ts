import type { DbOrTx } from "../db/client.ts";

// The edge gate (task 10.1). For a request to an app that has a policy, Caddy asks the server first (`forward_auth`, see proxy/caddy.ts) with what it knows about the
// request; the server answers pass, or the whole response to send instead. One check per kind of policy (deployment protection, the firewall) implements
// `GateCheck` and registers itself in `registry.ts`; the dispatcher in `gate.ts` never changes when one is added.

/** What a check is given. The address is the one Caddy saw on the connection, never a header the visitor could have set. */
export interface GateInput {
  /** The visitor's address as Caddy saw it. */
  clientIp: string;
  /** Two-letter ISO code from the country database, or null (unknown, or no database). */
  country: string | null;
  /** The host the visitor asked for, lower case, without a port. */
  host: string;
  method: string;
  /** The path without its query string. */
  path: string;
  /** The path and query string as the visitor sent them (a sign-in page sends the visitor back to this). */
  url: string;
  /** "http" or "https", as the visitor used. */
  scheme: string;
  userAgent: string;
  /** The visitor's cookies, parsed. */
  cookies: Readonly<Record<string, string>>;
}

/** Let the request through to the app. */
export const PASS = { pass: true } as const;
export type GatePass = typeof PASS;
/** Answer the visitor with this instead of passing the request on: Caddy sends it as it is. The status must not be 2xx (Caddy reads that as a pass). */
export interface GateResponse {
  pass: false;
  status: number;
  headers?: Readonly<Record<string, string | readonly string[]>>;
  body?: string;
}
export type GateResult = GatePass | GateResponse;

export interface GateCheck {
  /** For logs. */
  name: string;
  /**
   * Reads this check's policy into memory (so `applies` and `check` never query the database) and returns the ids of the apps that have a policy under it.
   * Called when the server starts and after `policyChanged()`. Those apps' addresses are the ones Caddy asks the gate about.
   */
  load(db: DbOrTx): Promise<ReadonlySet<string>>;
  /** Whether this host has a policy under this check: a synchronous look at what `load` read. A check that does not apply is not called, and costs no country lookup. */
  applies(host: string): boolean;
  check(input: GateInput): GateResult | Promise<GateResult>;
}
