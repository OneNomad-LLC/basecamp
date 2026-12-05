import { describe, expect, it } from "vitest";
import { collectorSource, ANALYTICS_INTAKE_PATH } from "../src/insights/collector.ts";
import { analyticsQuerySchema, analyticsViewSchema, analyticsLimits } from "../src/entities/analytics.ts";

// Task 10.6: the page-view half of the script, run against a small fake browser (the same script is run in a real one by apps/server/test/analytics.browser.test.ts).

function browser(url: string, referrer: string, on?: { speed: number; views: number }) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const loc = { href: url, pathname: "", search: "" };
  const setUrl = (u: string) => { const p = new URL(u, "http://app.test"); loc.href = p.href; loc.pathname = p.pathname; loc.search = p.search; };
  setUrl(url);
  const listeners: Record<string, () => void> = {};
  const hist = { pushState: (_s: unknown, _t: string, u: string) => setUrl(u), replaceState: (_s: unknown, _t: string, u: string) => setUrl(u) };
  const win: Record<string, unknown> = { innerWidth: 1280, ...(on ? { __ndOn: on } : {}) };
  const doc = { visibilityState: "visible", referrer, addEventListener() {}, removeEventListener() {} };
  const nav = { sendBeacon: (u: string, blob: { text: string }) => { sent.push({ url: u, body: JSON.parse(blob.text) }); return true; } };
  class FakeBlob { text: string; constructor(parts: string[]) { this.text = parts.join(""); } }
  new Function("window", "document", "location", "history", "navigator", "addEventListener", "performance", "Blob", "fetch", collectorSource)(
    win, doc, loc, hist, nav, (type: string, fn: () => void) => { listeners[type] = fn; }, { getEntriesByType: () => [] }, FakeBlob, () => { throw new Error("fetch is only for when sendBeacon fails"); });
  return { sent, go: (u: string) => hist.pushState(null, "", u), replace: (u: string) => hist.replaceState(null, "", u), back: (u: string) => { setUrl(u); listeners["popstate"]!(); } };
}

describe("the script's page views", () => {
  it("sends one view when the page loads, with the path, the referrer and the query for the UTM values", () => {
    const b = browser("http://app.test/pricing?utm_source=news", "https://news.example/story");
    expect(b.sent).toEqual([{ url: ANALYTICS_INTAKE_PATH, body: { path: "/pricing", referrer: "https://news.example/story", search: "?utm_source=news" } }]);
  });

  it("sends one more for each navigation to another path (pushState, replaceState, back), with the page it came from as the referrer, and none for the same path", () => {
    const b = browser("http://app.test/", "");
    b.go("/docs?q=1");
    b.go("/docs?q=2"); // the same path
    b.replace("/other");
    b.back("/docs?q=1");
    expect(b.sent.map((s) => [s.body.path, s.body.referrer ?? null])).toEqual([["/", null], ["/docs", "http://app.test/"], ["/other", "http://app.test/docs?q=1"], ["/docs", "http://app.test/other"]]);
    expect(b.sent.every((s) => s.url === ANALYTICS_INTAKE_PATH)).toBe(true);
  });

  it("sends nothing when the server says the app has page views off, and takes both jobs on when nothing says", () => {
    expect(browser("http://app.test/", "", { speed: 1, views: 0 }).sent).toEqual([]);
    expect(browser("http://app.test/", "", { speed: 0, views: 1 }).sent).toHaveLength(1);
    expect(browser("http://app.test/", "").sent).toHaveLength(1);
  });

  it("keeps what it sends within what the intake accepts", () => {
    const b = browser(`http://app.test/${"a".repeat(500)}?${"b=".repeat(500)}`, `https://x.example/${"c".repeat(2000)}`);
    expect(analyticsViewSchema.safeParse(b.sent[0]!.body).success).toBe(true);
    expect(JSON.stringify(b.sent[0]!.body).length).toBeLessThan(analyticsLimits.maxBodyBytes);
  });
});

describe("the query", () => {
  it("defaults to 7 days and 10 entries, and takes the filters as they are", () => {
    expect(analyticsQuerySchema.parse({})).toEqual({ range: "7d", limit: 10 });
    expect(analyticsQuerySchema.parse({ limit: "50", referrer: "", country: "DE" })).toEqual({ range: "7d", limit: 50, referrer: "", country: "DE" });
    expect(analyticsQuerySchema.safeParse({ limit: "51" }).success).toBe(false);
  });
});
