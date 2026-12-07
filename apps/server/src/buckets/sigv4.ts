import { createHash, createHmac } from "node:crypto";

// AWS Signature Version 4 for S3, path style, with nothing but node:crypto: the server only makes a handful of S3 calls (a bucket's CORS rule, emptying a
// bucket), so an S3 client library would be a dependency for twenty lines. The same file is what the test fixtures use to be "an app with an S3 library".

export interface S3Credentials { accessKeyId: string; secret: string; region: string }

const hex = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, which is what SigV4 asks for (encodeURIComponent leaves `!'()*` alone). */
export const encodeRfc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (p: string): string => p.split("/").map(encodeRfc3986).join("/");

const stamps = (now: Date) => { const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); return { amz: iso, date: iso.slice(0, 8) }; };
const signingKey = (secret: string, date: string, region: string) => hmac(hmac(hmac(hmac(`AWS4${secret}`, date), region), "s3"), "aws4_request");
const canonicalQuery = (q: Record<string, string>) => Object.entries(q).map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");

export interface S3Request {
  method: "GET" | "PUT" | "DELETE" | "POST" | "HEAD";
  /** `/<bucket>` or `/<bucket>/<key>`: the raw key, not encoded. */
  path: string;
  query?: Record<string, string>;
  body?: Buffer | string;
  headers?: Record<string, string>;
}

/** Makes a signed S3 request against `endpoint` (an origin, for example `http://127.0.0.1:3900`). */
export async function s3Fetch(endpoint: string, creds: S3Credentials, req: S3Request, now = new Date()): Promise<Response> {
  const u = new URL(endpoint);
  const body = req.body === undefined ? Buffer.alloc(0) : Buffer.from(req.body);
  const { amz, date } = stamps(now);
  const headers: Record<string, string> = { ...req.headers, host: u.host, "x-amz-content-sha256": hex(body), "x-amz-date": amz };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const query = canonicalQuery(req.query ?? {});
  const canonical = [req.method, encodePath(req.path), query, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), lower["x-amz-content-sha256"]].join("\n");
  const scope = `${date}/${creds.region}/s3/aws4_request`;
  const sig = createHmac("sha256", signingKey(creds.secret, date, creds.region)).update(`AWS4-HMAC-SHA256\n${amz}\n${scope}\n${hex(canonical)}`).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  const send = Object.fromEntries(Object.entries(headers).filter(([k]) => k !== "host")); // fetch sets Host itself, from the URL
  return fetch(`${u.origin}${encodePath(req.path)}${query ? `?${query}` : ""}`, { method: req.method, headers: { ...send, authorization }, ...(req.body === undefined ? {} : { body }) });
}

/** A presigned URL, the kind an app hands to a browser: valid for `expiresSeconds`, for the one method and path, signed for the host in `endpoint`. */
export function presignUrl(endpoint: string, creds: S3Credentials, req: { method: "GET" | "PUT"; path: string; expiresSeconds: number }, now = new Date()): string {
  const u = new URL(endpoint);
  const { amz, date } = stamps(now);
  const scope = `${date}/${creds.region}/s3/aws4_request`;
  const q: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${creds.accessKeyId}/${scope}`, "X-Amz-Date": amz, "X-Amz-Expires": String(req.expiresSeconds), "X-Amz-SignedHeaders": "host",
  };
  const query = canonicalQuery(q);
  const canonical = [req.method, encodePath(req.path), query, `host:${u.host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const sig = createHmac("sha256", signingKey(creds.secret, date, creds.region)).update(`AWS4-HMAC-SHA256\n${amz}\n${scope}\n${hex(canonical)}`).digest("hex");
  return `${u.origin}${encodePath(req.path)}?${query}&X-Amz-Signature=${sig}`;
}
