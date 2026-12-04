import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { withTestApp } from "./app.ts";

// The built dashboard served at / (src/http/pages/dashboard.ts), with a stand-in build: index.html and one hashed asset.
const dir = mkdtempSync(join(tmpdir(), "nd-dashboard-"));
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "index.html"), '<!doctype html><html lang="en"><head><script type="module" src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>');
writeFileSync(join(dir, "assets", "index-abc123.js"), "console.log('dashboard')");
writeFileSync(join(dir, "assets", "Geist-x1.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32]));

const t = withTestApp({ config: { dashboardDir: dir } });
beforeEach(() => t.reset());
const get = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers });
const isDashboard = (body: string) => body.includes('<div id="root">');

describe("the dashboard", () => {
  it("answers / and the app's own paths for a signed-in person, with a policy that allows only its fonts and data: masks beyond the plain pages'", async () => {
    const { cookie } = await t.signedInOwner();
    for (const url of ["/", "/tokens", "/projects", "/projects/web", "/projects/web/apps/api/deployments/dep_x/logs"]) {
      const res = await get(url, { cookie });
      expect(res.statusCode, url).toBe(200);
      expect(isDashboard(res.body), url).toBe(true);
      expect(res.headers["cache-control"], url).toBe("no-store");
      const csp = String(res.headers["content-security-policy"]);
      for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: https://github.com https://avatars.githubusercontent.com", "font-src 'self'", "connect-src 'self'", "frame-ancestors 'none'"]) expect(csp, url).toContain(part);
      expect(csp).not.toMatch(/unsafe|\*/);
    }
  });

  it("is the sign-in page, and sends a signed-out person there from its other paths, keeping where they were", async () => {
    await t.signedInOwner(); // setup is complete: an owner exists
    expect(isDashboard((await get("/login")).body)).toBe(true);
    const res = await get("/projects/web/apps/api?x=1");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/login?next=${encodeURIComponent("/projects/web/apps/api?x=1")}`);
    expect((await get("/")).headers.location).toBe("/login");
  });

  it("leaves setup to the plain page while no owner exists", async () => {
    const res = await get("/");
    expect(res.statusCode).toBe(200);
    expect(isDashboard(res.body)).toBe(false);
    expect(res.body).toContain("setup-link");
  });

  it("serves its hashed files for a year and nothing else under /assets", async () => {
    const js = await get("/assets/index-abc123.js");
    expect(js.statusCode).toBe(200);
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect((await get("/assets/Geist-x1.woff2")).headers["content-type"]).toBe("font/woff2");
    for (const url of ["/assets/nope.js", "/assets/..%2Findex.html", "/assets/..%2F..%2Fpackage.json"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json().code, url).toBe("not_found");
    }
  });

  it("keeps the plain setup and CLI approval pages, and the API's own 404", async () => {
    const { cookie } = await t.signedInOwner();
    for (const url of ["/setup", "/cli-login?code=BCDF-GHJK"]) {
      const res = await get(url, { cookie });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toContain("/_plain/");
    }
    expect((await get("/v1/nothing-here", { cookie })).json().code).toBe("not_found");
  });
});
