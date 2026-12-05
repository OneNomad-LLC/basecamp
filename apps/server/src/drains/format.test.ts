import { describe, expect, it } from "vitest";
import type { DrainLine } from "@onenomad/schema/entities/drain";
import { Batcher } from "./batcher.ts";
import { buildRequest, sign, SIGNATURE_HEADER, syslogFrames, syslogMessage } from "./format.ts";

const dep = "dep_0123456789abcdefghjkmnpqrs" as DrainLine["deploymentId"];
const runtime: DrainLine = { timestamp: "2026-12-04T10:00:00.123Z", source: "runtime", project: "shop", app: "web", environment: "production", deploymentId: dep, stream: "stderr", message: "boom: out of memory" };
const request: DrainLine = { timestamp: "2026-12-04T10:00:01.000Z", source: "request", project: "shop", app: "web", environment: "preview", deploymentId: dep, host: "web.example.test", method: "GET", path: "/api/users/42", status: 503, durationMs: 12.5, bytes: 321 };

describe("the signature", () => {
  it("is the HMAC-SHA256 of the exact body with the drain's secret, in hex", () => {
    // The textbook vector: HMAC_SHA256("key", "The quick brown fox jumps over the lazy dog").
    expect(sign("The quick brown fox jumps over the lazy dog", "key")).toBe("sha256=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });
});

describe("an HTTPS drain", () => {
  it("sends NDJSON, one JSON line per log line, signed over the body", () => {
    const r = buildRequest({ kind: "https", url: "https://logs.example.test/in", format: "ndjson", headers: { "X-Team": "ops" } }, [runtime, request], "ds_secret");
    expect(r.url).toBe("https://logs.example.test/in");
    expect(r.headers["content-type"]).toBe("application/x-ndjson");
    expect(r.headers["X-Team"]).toBe("ops");
    expect(r.headers[SIGNATURE_HEADER]).toBe(sign(r.body, "ds_secret"));
    const rows = r.body.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toEqual([runtime, request]);
    expect(r.body.endsWith("\n")).toBe(true);
  });

  it("sends one JSON array when asked, and a custom header cannot replace the signature", () => {
    const r = buildRequest({ kind: "https", url: "https://logs.example.test/in", format: "json", headers: { [SIGNATURE_HEADER]: "sha256=forged" } }, [runtime], "ds_secret");
    expect(r.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(r.body)).toEqual([runtime]);
    expect(r.headers[SIGNATURE_HEADER]).toBe(sign(r.body, "ds_secret"));
  });
});

describe("the presets", () => {
  it("Datadog: the site's intake, the key in DD-API-KEY, a JSON array with its reserved attributes", () => {
    const r = buildRequest({ kind: "datadog", site: "datadoghq.eu", apiKey: "dd-key-123456" }, [runtime, request], null);
    expect(r.url).toBe("https://http-intake.logs.datadoghq.eu/api/v2/logs");
    expect(r.headers).toMatchObject({ "DD-API-KEY": "dd-key-123456", "content-type": "application/json" });
    const [a, b] = JSON.parse(r.body) as Record<string, unknown>[];
    expect(a).toMatchObject({ ddsource: "basecamp", service: "web", date: runtime.timestamp, status: "error", message: "boom: out of memory", ddtags: "project:shop,app:web,env:production,source:runtime" });
    expect(b).toMatchObject({ status: "error", message: "GET /api/users/42 503", http: { status_code: 503, method: "GET", url: "/api/users/42" }, duration: 12_500_000 });
    expect(a).not.toHaveProperty("http");
  });

  it("Axiom: the dataset's ingest address, a bearer token, NDJSON with _time", () => {
    const r = buildRequest({ kind: "axiom", dataset: "basecamp-logs", token: "xaat-token-1" }, [runtime], null);
    expect(r.url).toBe("https://api.axiom.co/v1/datasets/basecamp-logs/ingest");
    expect(r.headers).toMatchObject({ authorization: "Bearer xaat-token-1", "content-type": "application/x-ndjson" });
    expect(JSON.parse(r.body.trim())).toMatchObject({ _time: runtime.timestamp, message: "boom: out of memory", project: "shop", source: "runtime" });
    expect(buildRequest({ kind: "axiom", dataset: "d", token: "xaat-token-1", host: "api.eu.example.test" }, [runtime], null).url).toBe("https://api.eu.example.test/v1/datasets/d/ingest");
  });

  it("Better Stack: the source's ingesting host, a bearer token, a JSON array with dt and message", () => {
    const r = buildRequest({ kind: "betterstack", host: "s1234.eu-nbg-2.betterstackdata.com", token: "bs-token-1" }, [request], null);
    expect(r.url).toBe("https://s1234.eu-nbg-2.betterstackdata.com/");
    expect(r.headers).toMatchObject({ authorization: "Bearer bs-token-1", "content-type": "application/json" });
    expect(JSON.parse(r.body)).toEqual([expect.objectContaining({ dt: request.timestamp, message: "GET /api/users/42 503", status: 503, path: "/api/users/42" })]);
  });
});

describe("syslog", () => {
  it("is an RFC 5424 message: priority, version, time, host, app, no process id, message id, structured data, text", () => {
    expect(syslogMessage(runtime)).toBe(`<11>1 2026-12-04T10:00:00.123Z basecamp web - runtime [basecamp@32473 project="shop" app="web" environment="production" deployment="${dep}"] boom: out of memory`);
    expect(syslogMessage(request)).toMatch(/^<11>1 .* web - request \[.*\] GET \/api\/users\/42 503$/);
    expect(syslogMessage({ ...runtime, stream: "stdout", message: "line one\nline two" })).toMatch(/^<14>1 .*line one line two$/);
  });

  it("escapes what structured data cannot hold and keeps a header field printable", () => {
    const m = syslogMessage({ ...runtime, project: 'a"b]c\\d', app: "my app" });
    expect(m).toContain('project="a\\"b\\]c\\\\d"');
    expect(m.split(" ")[3]).toBe("my_app");
  });

  it("frames each message with its length in bytes (RFC 5425)", () => {
    const text = syslogFrames([{ ...runtime, message: "héllo" }]);
    const m = syslogMessage({ ...runtime, message: "héllo" });
    expect(text).toBe(`${Buffer.byteLength(m)} ${m}`);
    expect(Buffer.byteLength(m)).toBe(m.length + 1);
  });
});

describe("the buffer", () => {
  it("drops the oldest line when it is full and counts the loss", () => {
    const b = new Batcher<number>(3);
    for (const n of [1, 2, 3, 4, 5]) b.push(n);
    expect(b.size).toBe(3);
    expect(b.take(10)).toEqual([3, 4, 5]);
    expect(b.takeDropped()).toBe(2);
    expect(b.takeDropped()).toBe(0);
  });

  it("puts a failed batch back in front of the newer lines, and the overflow is the oldest", () => {
    const b = new Batcher<number>(4);
    b.push(1); b.push(2); b.push(3);
    const batch = b.take(2); // [1, 2]
    b.push(4); b.push(5); // 3 4 5
    b.putBack(batch); // 1 2 3 4 5 -> cap 4: 1 goes
    expect(b.take(10)).toEqual([2, 3, 4, 5]);
    expect(b.takeDropped()).toBe(1);
  });
});
