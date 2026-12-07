// DNS providers (task 12.1): one small interface and an adapter for each provider, so the routes never know whose API they talk to. Basecamp only calls the
// provider's API; it never answers DNS. A record is the same shape whoever holds it; each adapter maps its provider's shape, TTL limits and errors to it.

export interface DnsZoneInfo {
  /** The zone's name, lower case, for example `example.com`. */
  name: string;
  /** False when the provider lets this token see the zone but not change it. */
  writable: boolean;
  /** Why it is not writable and what to do, or that another provider answers for it; null otherwise. */
  note: string | null;
  /** The nameservers that answer for the zone when they are not this provider's, so a change here is not seen; null when it answers, or when it could not be told. Set by the routes, not the adapters; absent in zones stored before it existed. */
  servedElsewhere?: string | null;
}

export interface DnsRecord {
  /** The provider's own id for the record. */
  id: string;
  /** Relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. */
  name: string;
  type: string;
  /** What the record holds. A hostname is fully qualified with no trailing dot. An MX value is the mail host (the priority is separate); an SRV value is `weight port target`; a CAA value is `flags tag "value"`; a TXT value has no quotes around it. */
  value: string;
  /** Seconds; null when the provider chooses (Cloudflare's "automatic"). */
  ttl: number | null;
  /** MX and SRV only; null otherwise. */
  priority: number | null;
  /** Cloudflare only: whether its proxy answers for the name. Information, never set from here (records Basecamp makes are not proxied); null elsewhere. */
  proxied: boolean | null;
}

export interface DnsRecordInput {
  name: string;
  type: string;
  value: string;
  ttl?: number | null;
  priority?: number | null;
}

export interface DnsAdapter {
  listZones(): Promise<DnsZoneInfo[]>;
  listRecords(zone: string): Promise<DnsRecord[]>;
  createRecord(zone: string, input: DnsRecordInput): Promise<DnsRecord>;
  updateRecord(zone: string, id: string, input: DnsRecordInput): Promise<DnsRecord>;
  deleteRecord(zone: string, id: string): Promise<void>;
  /** The provider's own nameservers for a zone it holds: where a domain's nameservers point for this provider to answer. */
  nameservers(zone: string): Promise<string[]>;
  /** Makes an empty zone. Only a provider whose zones are made through its API has it (DigitalOcean). */
  createZone?(name: string): Promise<void>;
  // The registrar's side, only where domains are registered (Porkbun): the nameservers the registry has for the domain, and its DNSSEC DS records.
  getNameservers?(domain: string): Promise<string[]>;
  setNameservers?(domain: string, nameservers: readonly string[]): Promise<void>;
  /** How many DNSSEC records (DS or key data) the registry has for the domain. */
  dnssecRecords?(domain: string): Promise<number>;
}

export type DnsProviderReason =
  | "bad_credentials" // the provider does not accept the token
  | "no_permission" // the token is valid but may not do this (a scope, an address or domain limit)
  | "not_found" // the zone or record is not there
  | "api_access_off" // Porkbun: API access is off for the domain
  | "ttl_too_low" // below the provider's minimum
  | "rate_limited"
  | "unreachable" // no answer at all
  | "rejected"; // the provider refused the request and said why

/** A provider's refusal in words a person can act on. The message carries the provider's own reason and never a token. */
export class DnsProviderError extends Error {
  readonly reason: DnsProviderReason;
  constructor(reason: DnsProviderReason, message: string) {
    super(message);
    this.name = "DnsProviderError";
    this.reason = reason;
  }
}

export interface DnsAdapterOptions {
  /** The provider's API address. Unset: the real one. Tests point it at a fake. */
  baseUrl?: string | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** How long to wait before the one retry after a provider says "too many requests". Tests make it short. */
  rateLimitWaitMs?: number;
}

export interface Call { method: string; path: string; headers: Record<string, string>; body?: unknown }
export interface Answer { status: number; json: unknown }

/** How long a provider may take to answer one call. */
const DEFAULT_TIMEOUT_MS = 15_000;
/** The most pages of records an adapter reads from one zone: a guard against a provider that never says it is done. */
export const MAX_RECORD_PAGES = 500;

/** One HTTP call to a provider. Never throws for an HTTP status; throws `unreachable` when there is no answer. `secrets` are cut out of anything said. */
export async function callProvider(name: string, base: string, call: Call, secrets: string[], o: DnsAdapterOptions): Promise<Answer> {
  const clean = (s: string) => redact(s, secrets);
  try {
    const res = await (o.fetch ?? fetch)(base.replace(/\/$/, "") + call.path, {
      method: call.method,
      headers: { accept: "application/json", ...(call.body === undefined ? {} : { "content-type": "application/json" }), ...call.headers },
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
      signal: AbortSignal.timeout(o.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* a body that is not JSON is read as no body */ }
    return { status: res.status, json };
  } catch (e) {
    const why = e instanceof Error && e.name === "TimeoutError" ? "it did not answer in time" : e instanceof Error ? clean((e.cause as Error | undefined)?.message ?? e.message) : "no answer";
    throw new DnsProviderError("unreachable", `${name} could not be reached: ${why}.`);
  }
}

/** A secret shorter than this is not cut out: it would match ordinary words. Every real token and key is far longer. */
const MIN_REDACTED_LENGTH = 4;

/** The text with every secret replaced, so a provider that echoes a header or a body back cannot put a token in a message. */
export function redact(text: string, secrets: string[]): string {
  return secrets.filter((s) => s.length >= MIN_REDACTED_LENGTH).reduce((t, s) => t.split(s).join("[hidden]"), text);
}

/** The most of a provider's own reason that goes into a message. */
const MAX_REASON_LENGTH = 300;

/** The answer as a refusal in words: by status first (the same on every provider), with the provider's own reason after it. */
export function refusal(name: string, status: number, reason: string, secrets: string[]): DnsProviderError {
  const why = redact(reason, secrets).trim().slice(0, MAX_REASON_LENGTH) || `status ${status}`;
  if (status === 401) return new DnsProviderError("bad_credentials", `${name} did not accept the token: ${why}`);
  if (status === 403) return new DnsProviderError("no_permission", `${name} does not allow this token to do that: ${why}`);
  if (status === 404) return new DnsProviderError("not_found", `${name} has no such zone or record: ${why}`);
  if (status === 429) return new DnsProviderError("rate_limited", `${name} says there have been too many requests: ${why}`);
  if (status >= 500) return new DnsProviderError("unreachable", `${name} is having trouble (status ${status}): ${why}`);
  return new DnsProviderError("rejected", `${name} refused it: ${why}`);
}

/** The text of an unknown JSON value, when it is a string. */
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const num = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** A name's zone-relative form: the apex is `@`. `www.example.com` in `example.com` is `www`. */
export function relative(fullName: string, zone: string): string {
  const n = fullName.replace(/\.$/, "").toLowerCase();
  if (n === zone) return "@";
  return n.endsWith(`.${zone}`) ? n.slice(0, -zone.length - 1) : n;
}

/** The fully qualified name of a zone-relative one. */
export const absolute = (name: string, zone: string): string => (name === "@" || name === "" ? zone : `${name}.${zone}`);

export const noDot = (host: string): string => host.trim().replace(/\.$/, "");

/** The record types whose value is a hostname, sent without a trailing dot. DigitalOcean adds SRV on purpose (see digitalocean.ts). Only Porkbun has ALIAS. */
export const hostnameTypes: readonly string[] = ["CNAME", "MX", "NS", "ALIAS"];

/** SRV value `weight port target`, and CAA value `flags tag "value"`, taken apart. Null when the value is not in that shape. */
export const srvParts = (value: string): { weight: number; port: number; target: string } | null => {
  const m = /^(\d+)\s+(\d+)\s+(\S+)$/.exec(value.trim());
  return m ? { weight: Number(m[1]), port: Number(m[2]), target: noDot(m[3]!) } : null;
};
export const caaParts = (value: string): { flags: number; tag: string; value: string } | null => {
  const m = /^(\d+)\s+(\w+)\s+"?(.*?)"?$/.exec(value.trim());
  return m ? { flags: Number(m[1]), tag: m[2]!, value: m[3]! } : null;
};
export const caaValue = (flags: number, tag: string, value: string): string => `${flags} ${tag} "${value}"`;

export const stripQuotes = (v: string): string => (v.length >= 2 && v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v);
