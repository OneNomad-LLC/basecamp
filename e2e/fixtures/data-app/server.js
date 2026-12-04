// An app that uses all three data services of the platform (task 6.8). GET /write?v=VALUE stores VALUE in a Postgres row, a Redis key and an object
// in the bucket; GET /read answers all three as JSON (null for what is missing or cannot be reached). GET /health answers ok.
// Reads DATABASE_URL, REDIS_URL and S3_* (what `camp db attach` and `camp buckets attach` inject). The S3 request is signed here (SigV4, path style).
// E2E_S3_VIA="host:port" (optional) connects to that address instead of the endpoint's name and keeps the endpoint's name as the Host header:
// a stand-in for DNS where the endpoint's name cannot be reached from a container (the test's documentation-range address).
import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import http from "node:http";
import process from "node:process";
import { URL } from "node:url";
import pg from "pg";
import Redis from "ioredis";

const { Client } = pg;

const sha256 = (d) => crypto.createHash("sha256").update(d).digest("hex");
const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();

function s3(method, key, body) {
  return new Promise((done, fail) => {
    const endpoint = new URL(process.env.S3_ENDPOINT);
    const path = `/${process.env.S3_BUCKET}/${key}`;
    const payload = Buffer.from(body ?? "");
    const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "");
    const day = stamp.slice(0, 8);
    const hash = sha256(payload);
    const region = process.env.S3_REGION;
    const canonical = [method, path, "", `host:${endpoint.host}\nx-amz-content-sha256:${hash}\nx-amz-date:${stamp}\n`, "host;x-amz-content-sha256;x-amz-date", hash].join("\n");
    const toSign = ["AWS4-HMAC-SHA256", stamp, `${day}/${region}/s3/aws4_request`, sha256(canonical)].join("\n");
    const signingKey = hmac(hmac(hmac(hmac("AWS4" + process.env.S3_SECRET_ACCESS_KEY, day), region), "s3"), "aws4_request");
    const authorization = `AWS4-HMAC-SHA256 Credential=${process.env.S3_ACCESS_KEY_ID}/${day}/${region}/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${crypto.createHmac("sha256", signingKey).update(toSign).digest("hex")}`;
    const via = process.env.E2E_S3_VIA ? process.env.E2E_S3_VIA.split(":") : null;
    const req = http.request({
      host: via ? via[0] : endpoint.hostname, port: via ? Number(via[1]) : endpoint.port || 80, method, path, agent: false, timeout: 15000,
      headers: { host: endpoint.host, "x-amz-content-sha256": hash, "x-amz-date": stamp, authorization, "content-length": payload.length },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("timeout", () => req.destroy(new Error("s3 timeout")));
    req.on("error", fail);
    req.end(payload);
  });
}

async function write(v) {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  try {
    await pg.query("create table if not exists kv (k text primary key, v text not null)");
    await pg.query("insert into kv (k, v) values ('value', $1) on conflict (k) do update set v = excluded.v", [v]);
  } finally { await pg.end(); }
  const redis = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try { await redis.set("value", v); } finally { redis.disconnect(); }
  const put = await s3("PUT", "data/value.txt", v);
  if (put.status !== 200) throw new Error(`bucket PUT answered ${put.status}: ${put.body.slice(0, 200)}`);
}

async function attempt(fn) {
  try { return (await fn()) ?? null; } catch { return null; }
}

async function read() {
  return {
    postgres: await attempt(async () => {
      const pg = new Client({ connectionString: process.env.DATABASE_URL });
      await pg.connect();
      try { return (await pg.query("select v from kv where k = 'value'")).rows[0]?.v; } finally { await pg.end(); }
    }),
    redis: await attempt(async () => {
      const redis = new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
      try { return await redis.get("value"); } finally { redis.disconnect(); }
    }),
    bucket: await attempt(async () => {
      const got = await s3("GET", "data/value.txt");
      return got.status === 200 ? got.body : null;
    }),
  };
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") return res.end("ok");
    if (url.pathname === "/write") { await write(url.searchParams.get("v") ?? ""); return res.end("written"); }
    if (url.pathname === "/read") { res.setHeader("content-type", "application/json"); return res.end(JSON.stringify(await read())); }
    res.statusCode = 404;
    res.end("not found");
  } catch (e) {
    res.statusCode = 500;
    res.end(String(e && e.message));
  }
}).listen(Number(process.env.PORT) || 8080);
