// One line of Caddy's JSON access log, and the route it belongs to. The log is written with the visitor's address, headers and query string
// taken out (proxy/caddy.ts `ensureAccessLog`), but the path is as the visitor sent it; this reads only the path, host, status, time and size, and drops the query string again in case a line has one.

export interface RequestLine {
  /** When Caddy wrote the line (the request has finished), milliseconds since the epoch. */
  at: number;
  host: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  bytes: number;
  /** The deployment that answered, while the app's route splits traffic between two versions (a rolling release, task 10.5); absent otherwise. */
  version?: string;
}

const MIN_LINE_LENGTH = 20; // shorter than any line with a time, a host and a uri
/** The route the table keeps for everything past the per-minute (or per-day) limit of distinct routes. */
export const OTHER_ROUTE = "other";

/** A Host header as the routes name it: lower case, without a port. */
export const hostName = (host: string): string => host.toLowerCase().replace(/:\d+$/, "");

/** A path or uri without its query string or fragment. */
export function pathOf(uri: string): string {
  const cut = uri.search(/[?#]/);
  return cut === -1 ? uri : uri.slice(0, cut);
}

/** The deployment id in the access log's upstream (`nd-<deployment id>:<port>`, see containerName), or undefined for anything else. */
export function versionOf(upstream: unknown): string | undefined {
  return typeof upstream === "string" ? /^nd-([a-z]+_[A-Za-z0-9]+):\d+$/.exec(upstream)?.[1] : undefined;
}

/** Null for anything that is not a finished request: a blank line, a line that is not JSON, one without a host or a time. */
export function parseLine(line: string): RequestLine | null {
  if (line.length < MIN_LINE_LENGTH || line[0] !== "{") return null;
  let j: { nd_upstream?: unknown; ts?: unknown; request?: { host?: unknown; uri?: unknown; method?: unknown }; duration?: unknown; size?: unknown; status?: unknown };
  try { j = JSON.parse(line); } catch { return null; }
  const host = j.request?.host;
  const uri = j.request?.uri;
  if (typeof j.ts !== "number" || typeof host !== "string" || typeof uri !== "string" || !host) return null;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    at: Math.round(j.ts * 1000),
    host: hostName(host),
    method: typeof j.request?.method === "string" ? j.request.method.slice(0, 16) : "",
    path: pathOf(uri),
    status: num(j.status),
    durationMs: num(j.duration) * 1000,
    bytes: Math.round(num(j.size)),
    ...(versionOf(j.nd_upstream) ? { version: versionOf(j.nd_upstream)! } : {}),
  };
}

/** 1 to 5 for 1xx to 5xx; 0 for a request that got no status (the visitor left before the answer). */
export const statusClassOf = (status: number): number => (status >= 100 && status < 600 ? Math.floor(status / 100) : 0);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hasDigit = /\d/;
const hasLetter = /[a-z]/i;
const MAX_SEGMENTS = 5;
export const MAX_ROUTE_LENGTH = 120;

// A whole segment that is an identifier: a number, a UUID, a long run of hex, a long token with a digit in it (cuid, ULID, nanoid, base64), or
// anything with an @ (an email address in a path is personal data, so it never reaches the table).
const isId = (s: string): boolean =>
  /^\d+$/.test(s) || UUID.test(s) || /^[0-9a-f]{12,}$/i.test(s) || (s.length >= 20 && /^[\w-]+$/.test(s) && hasDigit.test(s)) || s.includes("@") || s.includes("%40");

// A piece of a file name that looks like a content hash: `app-3f9a1c2b.js`, `chunk.9Xk2LmQ7.css`.
const isHash = (t: string): boolean => /^[0-9a-f]{8,}$/i.test(t) || (t.length >= 8 && hasDigit.test(t) && hasLetter.test(t));

function fileName(s: string): string {
  const ext = /\.[A-Za-z0-9]{1,5}$/.exec(s);
  const stem = ext ? s.slice(0, -ext[0].length) : s;
  const replaced = stem.split(/([-_.])/).map((t) => (isHash(t) ? ":hash" : t)).join("");
  return replaced + (ext?.[0] ?? "");
}

/**
 * The path with its identifiers replaced, so that the table stays small: `/api/users/42/posts/9f8e...` is `/api/users/:id/posts/:id`, and
 * `/_next/static/chunks/app-3f9a1c2b.js` is `/_next/static/chunks/app-:hash.js`. At most 5 segments are kept (`/*` stands for the rest), a trailing
 * slash is dropped and the root is `/`.
 */
export function normaliseRoute(path: string): string {
  const parts = path.split("/").filter(Boolean);
  const kept = parts.slice(0, MAX_SEGMENTS).map((s, i, a) => (isId(s) ? ":id" : i === a.length - 1 && parts.length <= MAX_SEGMENTS ? fileName(s) : s));
  if (parts.length > MAX_SEGMENTS) kept.push("*");
  // Printable ASCII only: a NUL or a lone surrogate in a path would make Postgres refuse the whole batch.
  const route = `/${kept.join("/")}`.replace(/[^\x21-\x7e]/g, "_");
  return route.length > MAX_ROUTE_LENGTH ? `${route.slice(0, MAX_ROUTE_LENGTH - 1)}*` : route;
}
