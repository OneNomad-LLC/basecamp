import { createHash } from "node:crypto";
import { s3Fetch, type S3Credentials } from "./sigv4.ts";

// What the server does to Garage: the admin API (v2) for buckets, keys, quotas and the website switch, and S3 itself (signed with a short-lived owner key)
// for what the admin API has no call for: a bucket's CORS rule and emptying it. `GarageOps` is the whole surface, so the routes and the job are
// tested against a fake of it and only the real thing needs a container.

export const GARAGE_REGION = "garage";
/** The Host the web endpoint is asked for: `<bucket alias>.web.garage.test`. Garage serves a bucket's website only for this Host, so Caddy's public route sets it. */
export const WEB_ROOT_DOMAIN = ".web.garage.test";

export interface GarageOps {
  /** The bucket under this global alias, made if it does not exist. Returns Garage's id for it. */
  createBucket(alias: string): Promise<string>;
  /** Website mode (public read of every object) and the size quota. */
  configureBucket(bucketId: string, o: { public: boolean; maxSizeMb: number | null }): Promise<void>;
  /** A new access key. The secret is only ever returned here. */
  createKey(name: string): Promise<{ accessKeyId: string; secret: string }>;
  /** Read and write on this bucket, nothing else. */
  allowKey(bucketId: string, accessKeyId: string): Promise<void>;
  /** The key stops working at once. A key that is already gone is fine. */
  deleteKey(accessKeyId: string): Promise<void>;
  /** Replaces the bucket's CORS rule with one that allows these origins; none removes the rule. */
  setCors(bucketId: string, alias: string, origins: string[]): Promise<void>;
  usage(bucketId: string): Promise<{ objects: number; bytes: number }>;
  /** Empties the bucket (every object and unfinished upload), then deletes it. Repeatable. */
  deleteBucket(bucketId: string, alias: string): Promise<void>;
  /** The server's own S3 key, allowed on this bucket (made on first use, the same key every time): what lists, deletes and signs addresses for the file browser. */
  platformCredentials(bucketId: string): Promise<S3Credentials>;
  /** One folder level of the bucket: `prefix` is empty or ends in `/`. */
  listObjects(bucketId: string, alias: string, o: { prefix: string; cursor?: string; limit: number }): Promise<ObjectPage>;
  /** One object's size, or null when there is none under this key. */
  statObject(bucketId: string, alias: string, key: string): Promise<{ size: number; lastModified: string | null } | null>;
  deleteObject(bucketId: string, alias: string, key: string): Promise<void>;
}

export interface ObjectPage { folders: string[]; objects: { key: string; size: number; lastModified: string | null }[]; nextCursor: string | null }

export class GarageError extends Error {
  readonly status: number | undefined;
  constructor(message: string, status?: number) { super(message); this.name = "GarageError"; this.status = status; }
}

const xmlText = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) =>
  e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? "\"" : e === "apos" ? "'" : String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export class HttpGarageOps implements GarageOps {
  private readonly o: { adminUrl: string; s3Url: string; token: string; platform?: { accessKeyId: string; secret: string } };
  constructor(o: { adminUrl: string; s3Url: string; token: string; platform?: { accessKeyId: string; secret: string } }) { this.o = o; }

  async admin<T = unknown>(method: "GET" | "POST", path: string, body?: unknown, ok: number[] = []): Promise<{ status: number; json: T }> {
    let res: Response;
    try {
      res = await fetch(`${this.o.adminUrl}/v2/${path}`, {
        method, signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${this.o.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      throw new GarageError(`The storage server could not be reached: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    if (!res.ok && !ok.includes(res.status)) throw new GarageError(`The storage server answered ${res.status} to ${path.split("?")[0]}: ${text.slice(0, 200)}`, res.status);
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  }

  async createBucket(alias: string): Promise<string> {
    const found = await this.admin<{ id: string }>("GET", `GetBucketInfo?globalAlias=${encodeURIComponent(alias)}`, undefined, [404]);
    if (found.status === 200) return found.json.id;
    return (await this.admin<{ id: string }>("POST", "CreateBucket", { globalAlias: alias })).json.id;
  }

  async configureBucket(id: string, o: { public: boolean; maxSizeMb: number | null }): Promise<void> {
    await this.admin("POST", `UpdateBucket?id=${id}`, {
      websiteAccess: o.public ? { enabled: true, indexDocument: "index.html" } : { enabled: false },
      quotas: { maxSize: o.maxSizeMb === null ? null : o.maxSizeMb * 1024 * 1024, maxObjects: null },
    });
  }

  async createKey(name: string): Promise<{ accessKeyId: string; secret: string }> {
    const k = (await this.admin<{ accessKeyId: string; secretAccessKey: string }>("POST", "CreateKey", { name })).json;
    return { accessKeyId: k.accessKeyId, secret: k.secretAccessKey };
  }

  async allowKey(bucketId: string, accessKeyId: string, owner = false): Promise<void> {
    await this.admin("POST", "AllowBucketKey", { bucketId, accessKeyId, permissions: { read: true, write: true, owner } });
  }

  async deleteKey(accessKeyId: string): Promise<void> {
    await this.admin("POST", `DeleteKey?id=${encodeURIComponent(accessKeyId)}`, undefined, [404]);
  }

  /** Runs `use` with a key that owns the bucket and exists only for the call. */
  private async withOwnerKey<T>(bucketId: string, use: (c: S3Credentials) => Promise<T>): Promise<T> {
    const key = await this.createKey("nd-platform-temporary");
    try {
      await this.allowKey(bucketId, key.accessKeyId, true);
      return await use({ accessKeyId: key.accessKeyId, secret: key.secret, region: GARAGE_REGION });
    } finally {
      await this.deleteKey(key.accessKeyId).catch(() => undefined);
    }
  }

  private async s3(c: S3Credentials, req: Parameters<typeof s3Fetch>[2], ok: number[] = []): Promise<string> {
    let res: Response;
    try { res = await s3Fetch(this.o.s3Url, c, req); } catch (e) { throw new GarageError(`The storage server could not be reached: ${e instanceof Error ? e.message : String(e)}`); }
    const text = await res.text();
    if (!res.ok && !ok.includes(res.status)) throw new GarageError(`The storage server answered ${res.status} to ${req.method} ${req.path}: ${text.slice(0, 200)}`, res.status);
    return text;
  }

  async setCors(bucketId: string, alias: string, origins: string[]): Promise<void> {
    await this.withOwnerKey(bucketId, async (c) => {
      if (origins.length === 0) { await this.s3(c, { method: "DELETE", path: `/${alias}`, query: { cors: "" } }, [404]); return; }
      const xml = `<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration><CORSRule>${origins.map((o) => `<AllowedOrigin>${xmlEscape(o)}</AllowedOrigin>`).join("")}`
        + `${["GET", "PUT", "POST", "DELETE", "HEAD"].map((m) => `<AllowedMethod>${m}</AllowedMethod>`).join("")}<AllowedHeader>*</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
      await this.s3(c, { method: "PUT", path: `/${alias}`, query: { cors: "" }, body: xml, headers: { "content-type": "application/xml", "content-md5": createHash("md5").update(xml).digest("base64") } });
    });
  }

  async usage(bucketId: string): Promise<{ objects: number; bytes: number }> {
    const b = (await this.admin<{ objects: number; bytes: number }>("GET", `GetBucketInfo?id=${bucketId}`)).json;
    return { objects: b.objects, bytes: b.bytes };
  }

  async platformCredentials(bucketId: string): Promise<S3Credentials> {
    const p = this.o.platform;
    if (!p) throw new GarageError("The server has no key of its own for the storage.");
    // Garage keeps an imported key like any other: made once, then only allowed on each bucket.
    if ((await this.admin("GET", `GetKeyInfo?id=${encodeURIComponent(p.accessKeyId)}`, undefined, [404])).status === 404) {
      await this.admin("POST", "ImportKey", { accessKeyId: p.accessKeyId, secretAccessKey: p.secret, name: "nd-platform" }, [409]);
    }
    await this.allowKey(bucketId, p.accessKeyId);
    return { accessKeyId: p.accessKeyId, secret: p.secret, region: GARAGE_REGION };
  }

  async listObjects(bucketId: string, alias: string, o: { prefix: string; cursor?: string; limit: number }): Promise<ObjectPage> {
    const c = await this.platformCredentials(bucketId);
    const xml = await this.s3(c, { method: "GET", path: `/${alias}`, query: { "list-type": "2", delimiter: "/", prefix: o.prefix, "max-keys": String(o.limit), ...(o.cursor ? { "continuation-token": o.cursor } : {}) } });
    const tag = (block: string, name: string) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block); return m ? xmlText(m[1]!) : null; };
    return {
      folders: [...xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)].map((m) => tag(m[1]!, "Prefix")!),
      objects: [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((m) => ({ key: tag(m[1]!, "Key")!, size: Number(tag(m[1]!, "Size")), lastModified: tag(m[1]!, "LastModified") })),
      nextCursor: tag(xml, "IsTruncated") === "true" ? tag(xml, "NextContinuationToken") : null,
    };
  }

  async statObject(bucketId: string, alias: string, key: string): Promise<{ size: number; lastModified: string | null } | null> {
    const c = await this.platformCredentials(bucketId);
    let res: Response;
    try { res = await s3Fetch(this.o.s3Url, c, { method: "HEAD", path: `/${alias}/${key}` }); } catch (e) { throw new GarageError(`The storage server could not be reached: ${e instanceof Error ? e.message : String(e)}`); }
    if (res.status === 404) return null;
    if (!res.ok) throw new GarageError(`The storage server answered ${res.status} to HEAD ${alias}/${key}.`, res.status);
    const modified = res.headers.get("last-modified");
    return { size: Number(res.headers.get("content-length") ?? 0), lastModified: modified ? new Date(modified).toISOString() : null };
  }

  async deleteObject(bucketId: string, alias: string, key: string): Promise<void> {
    await this.s3(await this.platformCredentials(bucketId), { method: "DELETE", path: `/${alias}/${key}` }, [404]);
  }

  async deleteBucket(bucketId: string, alias: string): Promise<void> {
    const gone = (await this.admin("GET", `GetBucketInfo?id=${bucketId}`, undefined, [404])).status === 404;
    if (gone) return;
    await this.withOwnerKey(bucketId, async (c) => {
      // Each pass lists from the front and deletes what it found, so no continuation token is needed: it ends when a listing is empty.
      for (;;) {
        const page = await this.s3(c, { method: "GET", path: `/${alias}`, query: { "list-type": "2", "max-keys": "1000" } });
        const keys = [...page.matchAll(/<Key>([\s\S]*?)<\/Key>/g)].map((m) => xmlText(m[1]!));
        if (keys.length === 0) break;
        await Promise.all(Array.from({ length: Math.min(16, keys.length) }, async (_u, i) => { for (let j = i; j < keys.length; j += 16) await this.s3(c, { method: "DELETE", path: `/${alias}/${keys[j]!}` }, [404]); }));
      }
    });
    await this.admin("POST", "CleanupIncompleteUploads", { bucketId, olderThanSecs: 0 }).catch(() => undefined);
    await this.admin("POST", `DeleteBucket?id=${bucketId}`, undefined, [404]);
  }
}
