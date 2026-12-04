import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

// A small AWS Signature Version 4 signer and an S3 client over it, for the off-server backup copy (task 6.4). No dependency: the AWS SDK is far larger than the three
// calls needed (PUT, DELETE, GET). Path-style addressing only (`<endpoint>/<bucket>/<key>`), which every S3-compatible store accepts.
// shortcut: a file goes up in one PUT (S3's limit is 5 GB per object), streamed, never read into memory; multipart upload when a dump may pass that.

export const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();
export const EMPTY_SHA256 = sha256Hex("");

/** RFC 3986 encoding, as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ becomes %XX. */
const encode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The path as sent and as signed: each segment decoded and encoded once (S3 does not double-encode). */
export const canonicalPath = (pathname: string): string => pathname.split("/").map((s) => encode(decodeURIComponent(s))).join("/") || "/";

export interface SignInput {
  method: string;
  url: URL;
  /** The headers the request carries besides `host` and `x-amz-date`, which are added. Every one given is signed. */
  headers?: Record<string, string>;
  /** The hex SHA-256 of the body (`EMPTY_SHA256` for none), or `UNSIGNED-PAYLOAD`. */
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** `s3` unless another AWS service is signed (the published test vectors use `service`). */
  service?: string;
  now: Date;
}

/** Signs a request. Returns the two headers to add to it: `x-amz-date` and `authorization`. */
export function signV4(i: SignInput): { "x-amz-date": string; authorization: string } {
  const amzDate = i.now.toISOString().replace(/[-:]|\.\d{3}/g, ""); // 20130524T000000Z
  const day = amzDate.slice(0, 8);
  const service = i.service ?? "s3";
  const all: Record<string, string> = { host: i.url.host, "x-amz-date": amzDate };
  for (const [k, v] of Object.entries(i.headers ?? {})) all[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  const names = Object.keys(all).sort();
  const query = [...i.url.searchParams].map(([k, v]) => [encode(k), encode(v)] as const).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonical = [i.method, canonicalPath(i.url.pathname), query, names.map((n) => `${n}:${all[n]}\n`).join(""), names.join(";"), i.payloadHash].join("\n");
  const scope = `${day}/${i.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, day), i.region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
  return { "x-amz-date": amzDate, authorization: `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

export interface S3Target {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Put in front of every key; no leading slash. */
  prefix: string;
}

export type S3Body = { buffer: Buffer } | { file: string; size: number };

const IDLE_MS = 60_000;
const ERROR_BODY = 300;

/** `<prefix>/<name>`, or just the name when there is no prefix. */
export const keyOf = (t: Pick<S3Target, "prefix">, name: string): string => (t.prefix ? `${t.prefix.replace(/\/+$/, "")}/${name}` : name);

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/**
 * One signed request to `<endpoint>/<bucket>/<key>`. A file body is hashed first (a second read of a local file is cheap) and then streamed, so it
 * works over plain http too and never sits in memory. Resolves with the status and the (short) answer; rejects when the network fails.
 * 6.5 and 6.6 use this too: a download is `s3Request(t, "GET", key)` with `onBody` receiving the answer's stream.
 */
export function s3Request(t: S3Target, method: "PUT" | "DELETE" | "GET" | "HEAD", key: string, body?: S3Body, opts: { now?: () => Date; onBody?: (res: NodeJS.ReadableStream) => Promise<void> } = {}): Promise<{ status: number; text: string }> {
  return (async () => {
    const u = new URL(t.endpoint);
    u.pathname = canonicalPath(`${u.pathname.replace(/\/+$/, "")}/${t.bucket}/${key}`);
    const payloadHash = !body ? EMPTY_SHA256 : "buffer" in body ? sha256Hex(body.buffer) : await sha256File(body.file);
    const length = !body ? 0 : "buffer" in body ? body.buffer.length : body.size;
    const headers: Record<string, string> = { "x-amz-content-sha256": payloadHash, ...(body ? { "content-length": String(length) } : {}) };
    const signed = signV4({ method, url: u, headers, payloadHash, accessKeyId: t.accessKeyId, secretAccessKey: t.secretAccessKey, region: t.region, now: (opts.now ?? (() => new Date()))() });
    return new Promise<{ status: number; text: string }>((resolve, reject) => {
      const send = u.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send({ method, hostname: u.hostname, port: u.port || undefined, path: u.pathname, headers: { ...headers, ...signed, host: u.host } }, (res) => {
        const status = res.statusCode ?? 0;
        if (opts.onBody && status >= 200 && status < 300) { opts.onBody(res).then(() => resolve({ status, text: "" }), reject); return; }
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { if (text.length < ERROR_BODY) text += c; });
        res.on("end", () => resolve({ status, text: text.slice(0, ERROR_BODY) }));
        res.on("error", reject);
      });
      req.setTimeout(IDLE_MS, () => req.destroy(new Error(`The bucket did not answer for ${IDLE_MS / 1000} seconds.`)));
      req.on("error", (e: Error & { code?: string }) => reject(new Error(`Could not reach ${u.host}: ${e.code ?? e.message}`)));
      if (!body) req.end();
      else if ("buffer" in body) req.end(body.buffer);
      else createReadStream(body.file).on("error", reject).pipe(req);
    });
  })();
}

const ok = (r: { status: number; text: string }, action: string): void => {
  if (r.status < 200 || r.status >= 300) throw new Error(`${action}: the bucket answered ${r.status}${r.text ? ` (${r.text.replace(/\s+/g, " ").trim()})` : ""}.`);
};

export async function s3Put(t: S3Target, key: string, body: S3Body): Promise<void> {
  ok(await s3Request(t, "PUT", key, body), "Could not write to the bucket");
}
export async function s3Delete(t: S3Target, key: string): Promise<void> {
  ok(await s3Request(t, "DELETE", key), "Could not delete from the bucket");
}

/** Writes a small object and deletes it again: whether the endpoint, region, bucket and keys work. Returns null, or what went wrong. */
export async function testTarget(t: S3Target): Promise<string | null> {
  const key = keyOf(t, `connection-test-${Date.now()}.txt`);
  try {
    await s3Put(t, key, { buffer: Buffer.from("nomad backup connection test\n") });
    await s3Delete(t, key);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : "The bucket could not be written to.";
  }
}
