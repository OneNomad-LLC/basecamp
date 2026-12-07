import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bucketOf, addTo, mergeInto, percentile, type Hist } from "./hist.ts";
import { normaliseRoute, parseLine, statusClassOf } from "./parse.ts";

// The fixture is what Caddy 2.11.2 wrote (task 9.1), through the log configuration of proxy/caddy.ts ensureAccessLog: a real run against it is in
// proxy/caddy.accesslog.test.ts. The last line is a request for a host Caddy has no route for.
const lines = readFileSync(new URL("./fixtures/caddy-2.11.2-access.jsonl", import.meta.url), "utf8").split("\n").filter(Boolean);

describe("reading Caddy's access log lines", () => {
  it("reads the host, the path, the status, the time it took and the bytes sent", () => {
    const l = parseLine(lines[3]!)!;
    expect(l).toMatchObject({ host: "app.test", path: "/api/users/42", status: 200, bytes: 5 });
    expect(l.durationMs).toBeCloseTo(0.029, 2);
    expect(l.at).toBe(Math.round(1796407721.672891 * 1000));
  });

  it("has no query string, address or header in what it keeps, and cuts a query that a line still has", () => {
    for (const text of lines) expect(text).not.toMatch(/remote_ip|client_ip|User-Agent|headers|\?/);
    expect(parseLine('{"ts":1796407721.5,"request":{"host":"App.Test:8080","uri":"/a?token=secret#x"},"duration":0.5,"size":3,"status":200}')).toMatchObject({ host: "app.test", path: "/a", durationMs: 500 });
  });

  it("keeps a status of 0 (nothing was answered), and skips what is not a finished request", () => {
    expect(parseLine(lines.at(-1)!)).toMatchObject({ host: "nope.test", status: 0 });
    for (const bad of ["", "not json at all, long enough to try", "{\"ts\":1}", '{"ts":1796407721.5,"request":{"uri":"/"},"status":200}', '{"level":"info","ts":1.5,"msg":"a line with no request in it at all"}']) expect(parseLine(bad)).toBeNull();
  });

  it("reads the version that answered while a release splits traffic, and nothing otherwise", () => {
    const base = '{"ts":1796407721.5,"request":{"host":"a.test","uri":"/"},"duration":0.5,"size":3,"status":502,';
    expect(parseLine(`${base}"nd_upstream":"nd-dpl_01abc:3000"}`)).toMatchObject({ version: "dpl_01abc", status: 502 });
    expect(parseLine(`${base}"nd_upstream":"somewhere-else:3000"}`)).not.toHaveProperty("version");
    expect(parseLine(lines[3]!)).not.toHaveProperty("version");
  });

  it("puts a status in its class", () => {
    expect([100, 200, 301, 404, 500, 503, 0, 700].map(statusClassOf)).toEqual([1, 2, 3, 4, 5, 5, 0, 0]);
  });
});

describe("normalising a route", () => {
  it.each([
    ["/", "/"],
    ["", "/"],
    ["/about/", "/about"],
    ["/api/users/42", "/api/users/:id"],
    ["/api/users/42/posts/9f8e7d6c-1111-2222-3333-444455556666", "/api/users/:id/posts/:id"],
    ["/orders/65f1c2a9e4b0a1d2c3b4a596", "/orders/:id"],
    ["/s/V1StGXR8_Z5jdHi6B-myT", "/s/:id"],
    ["/blog/hello-world", "/blog/hello-world"],
    ["/_next/static/chunks/app-3f9a1c2b5d.js", "/_next/static/chunks/app-:hash.js"],
    ["/assets/index.Dq3x9KpL.css", "/assets/index.:hash.css"],
    ["/assets/logo.svg", "/assets/logo.svg"],
    ["/users/jane.doe@example.com/profile", "/users/:id/profile"],
    ["/users/jane%40example.com", "/users/:id"],
    ["/a/b/c/d/e/f/g", "/a/b/c/d/e/*"],
    ["/zz?x=1", "/zz"],
  ])("%s becomes %s", (path, route) => {
    expect(normaliseRoute(path.split("?")[0]!)).toBe(route);
  });

  it("writes plain printable text only, and nothing very long", () => {
    expect(normaliseRoute("/a\u0000b/\ud800/é")).toBe("/a_b/_/_");
    expect(normaliseRoute(`/${"x".repeat(500)}`).length).toBeLessThanOrEqual(120);
  });
});

describe("the duration histogram", () => {
  const hist = (ms: number[]): Hist => { const h: Hist = {}; for (const m of ms) addTo(h, m); return h; };
  const exact = (ms: number[], p: number): number => [...ms].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * ms.length) - 1)]!;

  it("reads a percentile within 13% of the exact one, over a spread of durations", () => {
    const ms = Array.from({ length: 5000 }, (_, i) => 0.3 + (i / 5000) ** 3 * 4000);
    const h = hist(ms);
    for (const p of [0.5, 0.95, 0.99]) expect(Math.abs(percentile(h, p)! - exact(ms, p)) / exact(ms, p), `p${p * 100}`).toBeLessThan(0.13);
  });

  it("gives the same answer from two halves merged as from the whole, and null for nothing", () => {
    const ms = Array.from({ length: 1000 }, (_, i) => 1 + (i % 97) * 3.1);
    const merged = hist(ms.slice(0, 400));
    mergeInto(merged, hist(ms.slice(400)));
    expect(merged).toEqual(hist(ms));
    expect(percentile({}, 0.5)).toBeNull();
  });

  it("keeps the shortest and the longest durations in the first and the last bucket", () => {
    expect([0, 0.05, 1e9].map(bucketOf)).toEqual([0, 0, 63]);
  });
});
