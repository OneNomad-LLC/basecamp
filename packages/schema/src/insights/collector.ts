// Speed Insights (task 9.3): the script that runs in the visitor's browser. It is plain JavaScript in a string, because the server serves exactly these bytes
// at `/_basecamp/insights/script.js` and `@onenomad/insights` ships the same bytes: one source, no build step in the server image. It measures with the
// browser's own PerformanceObserver (no library), sets no cookie, reads no storage, and sends one beacon when the page is hidden or left:
//   { route: location.pathname, device: "mobile" | "desktop" (from the viewport width), lcp, inp, cls, fcp, ttfb }
// to the same origin. The server never receives anything else about the visitor, and keeps none of what the request itself carries (address, user agent).
// Web Analytics (task 10.6) rides on the same script: when the app has it on, the script also sends one page view when a page loads and one for each client-side
// navigation to another path (history.pushState, replaceState and back or forward), as { path, referrer, search } to ANALYTICS_INTAKE_PATH. The server keeps
// the path, the referrer's host and the UTM values of `search`, and nothing else of them. The server puts `window.__ndOn = { speed, views }` before the script to say
// which of the two the app has on; a page that inlines the script without it sends both, and the server refuses what is off.

export const INSIGHTS_PREFIX = "/_basecamp/insights";
export const INSIGHTS_SCRIPT_PATH = `${INSIGHTS_PREFIX}/script.js`;
export const INSIGHTS_INTAKE_PATH = `${INSIGHTS_PREFIX}/v`;
export const ANALYTICS_INTAKE_PATH = "/_basecamp/analytics/v";
/** A viewport narrower than this is a phone; the figures are kept apart for the two. */
export const MOBILE_MAX_WIDTH = 768;

export const collectorSource: string = String.raw`(function () {
  var w = window, d = document, P = w.PerformanceObserver;
  if (w.__ndInsights) return;
  w.__ndInsights = 1;
  var on = w.__ndOn || { speed: 1, views: 1 };
  function post(url, body) {
    var json = JSON.stringify(body);
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([json], { type: "application/json" }))) return;
      fetch(url, { method: "POST", body: json, keepalive: true, credentials: "omit", headers: { "content-type": "application/json" } });
    } catch (e) {}
  }
  if (on.views) {
    var lastPath = "", lastHref = "";
    var view = function (ref) {
      lastPath = location.pathname;
      lastHref = location.href;
      post("${ANALYTICS_INTAKE_PATH}", { path: location.pathname.slice(0, 200), referrer: ref ? ref.slice(0, 300) : undefined, search: location.search.slice(0, 300) });
    };
    var moved = function () { if (location.pathname !== lastPath) view(lastHref); };
    ["pushState", "replaceState"].forEach(function (k) {
      var o = history[k];
      history[k] = function () { var r = o.apply(this, arguments); moved(); return r; };
    });
    addEventListener("popstate", moved);
    if (d.visibilityState === "prerender") d.addEventListener("visibilitychange", function once() { d.removeEventListener("visibilitychange", once); view(d.referrer); });
    else view(d.referrer);
  }
  if (!on.speed || !P) return;
  var v = {}, sent = false, win = 0, winStart = 0, lastShift = 0, ints = {};
  var types = P.supportedEntryTypes || [];
  function watch(type, fn, extra) {
    if (types.indexOf(type) < 0) return;
    try {
      var o = new P(function (l) { l.getEntries().forEach(fn); }), opts = { type: type, buffered: true };
      for (var k in extra) opts[k] = extra[k];
      o.observe(opts);
    } catch (e) {}
  }
  var nav = performance.getEntriesByType("navigation")[0];
  if (nav && nav.responseStart > 0) v.ttfb = nav.responseStart;
  watch("paint", function (e) { if (e.name === "first-contentful-paint") v.fcp = e.startTime; });
  watch("largest-contentful-paint", function (e) { v.lcp = e.startTime; });
  if (types.indexOf("layout-shift") >= 0) v.cls = 0;
  watch("layout-shift", function (e) {
    if (e.hadRecentInput) return;
    if (e.startTime - lastShift > 1000 || e.startTime - winStart > 5000) { win = 0; winStart = e.startTime; }
    win += e.value;
    lastShift = e.startTime;
    if (win > v.cls) v.cls = win;
  });
  watch("event", function (e) {
    if (e.interactionId && !(ints[e.interactionId] >= e.duration)) ints[e.interactionId] = e.duration;
  }, { durationThreshold: 40 });
  function send() {
    if (sent) return;
    var all = Object.keys(ints).map(function (k) { return ints[k]; }).sort(function (a, b) { return b - a; });
    if (all.length) v.inp = all[Math.min(all.length - 1, Math.floor(all.length / 50))];
    var body = { route: location.pathname.slice(0, 200), device: w.innerWidth < ${MOBILE_MAX_WIDTH} ? "mobile" : "desktop" }, any = false;
    ["lcp", "inp", "cls", "fcp", "ttfb"].forEach(function (k) {
      if (typeof v[k] === "number" && isFinite(v[k])) { body[k] = Math.round(v[k] * 10000) / 10000; any = true; }
    });
    if (!any) return;
    sent = true;
    post("${INSIGHTS_INTAKE_PATH}", body);
  }
  addEventListener("visibilitychange", function () { if (d.visibilityState === "hidden") send(); });
  addEventListener("pagehide", send);
})();
`;
