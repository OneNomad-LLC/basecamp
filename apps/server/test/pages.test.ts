import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { defaultTokenScopes, elevatedTokenScopes } from "@onenomad/schema/entities/token";
import { createSetupLink, ensureOrganisation } from "../src/auth/setup.ts";
import { request } from "../src/http/pages/static/lib.js";
import { TEST_BASE_URL, withTestApp } from "./app.ts";

const t = withTestApp();
beforeEach(() => t.reset());

const get = (url: string, headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers });
const htmlPaths = ["/setup", "/login", "/cli-login?code=BCDF-GHJK"] as const;

// Pages that need a signed-in person ask for one first: use a cookie for `/` and `/cli-login`.
async function withSession() {
  const owner = await t.signedInOwner();
  return { cookie: owner.cookie };
}

describe("the pages", () => {
  it("serve HTML with the security headers", async () => {
    const { cookie } = await withSession();
    for (const url of [...htmlPaths, "/"]) {
      const res = await get(url, { cookie });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers["content-type"], url).toBe("text/html; charset=utf-8");
      const csp = String(res.headers["content-security-policy"]);
      for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "connect-src 'self'",
        "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) expect(csp, url).toContain(part);
      expect(csp).not.toMatch(/unsafe|\*|data:/);
      expect(res.headers["x-content-type-options"], url).toBe("nosniff");
      expect(res.headers["referrer-policy"], url).toBe("same-origin");
      expect(res.headers["cache-control"], url).toBe("no-store");
    }
  });

  it("have no inline script or style and no literal product name", async () => {
    const { cookie } = await withSession();
    for (const url of [...htmlPaths, "/"]) {
      const html = (await get(url, { cookie })).body;
      expect(html, url).toContain(brand.productName); // from brand, so it is there once built
      for (const m of html.matchAll(/<script\b([^>]*)>/gi)) expect(m[1], url).toMatch(/\bsrc="\/_plain\/[\w-]+\.js"/);
      expect(html, url).not.toMatch(/<script[^>]*>\s*[^<\s]/i); // no script body
      expect(html, url).not.toMatch(/<style\b|\sstyle=|\son[a-z]+=|javascript:/i);
      expect(html, url).toMatch(/<html lang="en">/);
      expect(html.match(/<h1\b/g), url).toHaveLength(1);
      expect(html.match(/<title>[^<]+<\/title>/), url).not.toBeNull();
    }
    // The product name is typed only in brand.ts: check the page sources too.
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = new URL("../src/http/pages/", import.meta.url);
    const sources = [...readdirSync(dir), ...readdirSync(new URL("static/", dir)).map((f) => `static/${f}`)]
      .filter((f) => /\.(ts|js|css)$/.test(f) && !f.endsWith(".test.ts"));
    for (const f of sources) expect(readFileSync(new URL(f, dir), "utf8"), f).not.toContain(brand.productName);
  });

  it("serve the scripts and stylesheet with the right types", async () => {
    for (const [file, type] of [["pages.css", "text/css"], ["setup.js", "text/javascript"], ["login.js", "text/javascript"],
      ["cli-login.js", "text/javascript"], ["home.js", "text/javascript"], ["lib.js", "text/javascript"], ["ui.js", "text/javascript"]] as const) {
      const res = await get(`/_plain/${file}`);
      expect(res.statusCode, file).toBe(200);
      expect(res.headers["content-type"], file).toBe(`${type}; charset=utf-8`);
      expect(res.headers["x-content-type-options"], file).toBe("nosniff");
    }
    expect((await get("/_plain/nope.js")).statusCode).toBe(404);
    expect((await get("/_plain/lib.d.ts")).statusCode).toBe(404);
  });

  it("serve the campfire as the favicon, and every page links it", async () => {
    const res = await get("/_plain/favicon.svg");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/svg+xml");
    expect(res.body).toMatch(/^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg' viewBox='0 0 32 32'>.*fill='#f97316'.*<\/svg>$/);
    const { cookie } = await withSession();
    for (const url of [...htmlPaths, "/"]) expect((await get(url, { cookie })).body, url).toContain('<link rel="icon" type="image/svg+xml" href="/_plain/favicon.svg">');
  });

  it("scripts never use innerHTML or write to the console", async () => {
    for (const file of ["setup.js", "login.js", "cli-login.js", "home.js", "lib.js", "ui.js"]) {
      const js = (await get(`/_plain/${file}`)).body;
      expect(js, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|console\./);
    }
  });

  it("do not touch the API: an unknown API path is still the JSON error and the pages are not under /v1", async () => {
    const res = await get("/v1/setup");
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toMatch(/json/);
    expect(res.json().code).toBe("not_found");
    expect(res.headers["content-security-policy"]).toBeUndefined();
    expect((await get("/v1/login")).json().code).toBe("not_found");
    expect((await get("/nothing-here")).json().code).toBe("not_found");
  });

  it("show the password rule from the server and the right autocomplete values", async () => {
    const setup = (await get("/setup")).body;
    expect(setup).toContain("At least 12 characters");
    expect(setup).toMatch(/id="password"[^>]*autocomplete="new-password"/);
    expect(setup).toMatch(/id="confirm"[^>]*autocomplete="new-password"/);
    expect(setup).toMatch(/id="email"[^>]*autocomplete="username"/);
    const login = (await get("/login")).body;
    expect(login).toMatch(/id="password"[^>]*autocomplete="current-password"/);
    expect(login).toMatch(/id="email"[^>]*autocomplete="username"/);
    // The two-factor step is in the markup, hidden until the password step asks for it.
    expect(login).toMatch(/<div id="code-step" hidden>[\s\S]*id="code"[^>]*autocomplete="one-time-code"/);
    expect(setup).toContain("camp-admin setup-link");
  });

  it("setup asks for an optional organisation name, which the script sends", async () => {
    const setup = (await get("/setup")).body;
    expect(setup).toMatch(/id="organisationName"[^>]*maxlength="100"/);
    expect(setup).not.toMatch(/id="organisationName"[^>]* required/);
    expect((await get("/_plain/setup.js")).body).toContain("organisationName");
  });

  it("every input has a label and its error is tied to it", async () => {
    for (const url of ["/setup", "/login"]) {
      const html = (await get(url)).body;
      for (const m of html.matchAll(/<input id="(\w+)"[^>]*aria-describedby="([^"]+)"/g)) {
        expect(html, `${url} label for ${m[1]}`).toContain(`<label for="${m[1]}">`);
        expect(m[2]).toContain(`${m[1]}-error`);
        expect(html).toMatch(new RegExp(`id="${m[1]}-error" role="alert"`));
      }
    }
  });

  it("setup page shows the setup form when setup is needed and the sign-in link when it is complete", async () => {
    expect((await get("/setup")).body).toContain('id="setup-form"');
    await t.signedInOwner();
    const done = (await get("/setup")).body;
    expect(done).not.toContain('id="setup-form"');
    expect(done).toContain('href="/login"');
  });

  it("cli-login lists default scopes as text and elevated scopes as unticked boxes", async () => {
    const { cookie } = await withSession();
    const html = (await get("/cli-login?code=BCDF-GHJK", { cookie })).body;
    for (const s of defaultTokenScopes) expect(html).toContain(`value="${s}" data-default="true"`);
    for (const s of elevatedTokenScopes) {
      expect(html).toMatch(new RegExp(`<input type="checkbox" id="scope-${s}" name="scope" value="${s}">`));
    }
    expect(html).not.toMatch(/checked/);
    // the client's own name, labelled as its claim and filled in by the script as text
    expect(html).toContain("The program says it is");
    expect(html).toContain('id="client"');
    expect(html).toContain('id="requested"');
    expect(html).toContain("Approve only if you just ran camp login yourself in a terminal.");
    expect(html).toContain("Approve");
    expect(html).toContain("Deny");
  });
});

describe("GET /", () => {
  it("says setup is needed when there is no owner", async () => {
    const res = await get("/");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("camp-admin setup-link");
    expect(res.body).not.toContain('id="signout"');
  });
  it("goes to /login when signed out and setup is complete", async () => {
    await t.signedInOwner();
    const res = await get("/");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/login");
    expect(res.headers["cache-control"]).toBe("no-store");
  });
  it("shows the landing page when signed in, and sends no one else's data in the HTML", async () => {
    const owner = await t.signedInOwner();
    const res = await get("/", { cookie: owner.cookie });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('id="signout"');
    expect(res.body).not.toContain("@");
  });
  it("tells a new owner what to do next: the two ways in, with the command name from brand and the server's address filled in by the script", async () => {
    const owner = await t.signedInOwner();
    const res = await get("/", { cookie: owner.cookie });
    const nd = brand.cliCommand;
    expect(res.body).toContain(`${nd} login`);
    expect(res.body).toContain(`${nd} deploy`);
    expect(res.body).toContain(`${nd} projects create`);
    expect(res.body).toContain(`data-prefix="${nd} login "`); // the script appends the address it was loaded from
    expect(res.body).not.toContain("<style");
    expect(res.body).not.toMatch(/<script(?![^>]*\bsrc=)/); // only external scripts
    expect(res.body).not.toMatch(/\bon\w+=|\bstyle=/);
    const home = readFileSync(new URL("../src/http/pages/static/home.js", import.meta.url), "utf8");
    expect(home).toContain("location.origin");
    expect(home).toContain('$("cmd-login").textContent');
    expect(home).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
  });
  it("treats a bad cookie as signed out", async () => {
    await t.signedInOwner();
    const res = await get("/", { cookie: `${t.deps.config.cookie.name}=nope` });
    expect(res.statusCode).toBe(302);
  });
});

describe("GET /cli-login", () => {
  it("goes to sign-in and comes back when signed out", async () => {
    const res = await get("/cli-login?code=BCDF-GHJK");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/login?next=${encodeURIComponent("/cli-login?code=BCDF-GHJK")}`);
  });
  it("encodes whatever the code holds, so it cannot add parameters", async () => {
    const res = await get("/cli-login?code=A%26next%3Dhttps%3A%2F%2Fevil.example");
    const next = new URL(String(res.headers.location), TEST_BASE_URL).searchParams.get("next")!;
    expect(next.startsWith("/cli-login?code=")).toBe(true);
    expect(new URL(next, TEST_BASE_URL).searchParams.get("code")).toBe("A&next=https://evil.example");
  });
});

describe("the sign-in page's next parameter", () => {
  it("is not echoed into the HTML, so no value of it can reach the page", async () => {
    for (const next of ["//evil.example", "https://evil.example", "/\\evil.example"]) {
      const res = await get(`/login?next=${encodeURIComponent(next)}`);
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("evil.example");
    }
  });
});

// The page scripts make these exact requests through `request` from lib.js. Run them here against a real
// listening server with Node's fetch, forwarding the cookie by hand (a browser does that itself).
describe("the page flows, driven with the pages' own request helper", () => {
  it("setup, sign-in and CLI approval work end to end, and the cross-site check still guards", async () => {
    const base = await t.listen();
    let cookie = "";
    const f = (extra: Record<string, string> = {}) => (url: string, init: RequestInit) =>
      fetch(base + url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(cookie ? { cookie } : {}), origin: TEST_BASE_URL, ...extra } })
        .then((res) => {
          const set = res.headers.get("set-cookie");
          if (set) cookie = set.split(";")[0]!;
          return res;
        });
    const api = (method: string, path: string, body?: unknown) => request(f(), method, path, body);

    const org = await ensureOrganisation(t.db);
    const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });

    // setup: a short password comes back as a field error, a good one signs in
    const short = await api("POST", "/v1/auth/setup", { setupToken: link.token, email: "owner@example.test", password: "short" });
    expect(short.ok).toBe(false);
    const ok = await api("POST", "/v1/auth/setup", { setupToken: link.token, email: "owner@example.test", password: "correct horse battery" });
    expect(ok.ok).toBe(true);
    expect(cookie).toContain(t.deps.config.cookie.name);
    const again = await api("POST", "/v1/auth/setup", { setupToken: link.token, email: "x@example.test", password: "correct horse battery" });
    expect(again).toMatchObject({ ok: false, error: { code: "setup_link_invalid" } });
    const me = await api("GET", "/v1/auth/me");
    expect(me).toMatchObject({ ok: true, data: { user: { email: "owner@example.test" } } });

    // the landing page now loads for this cookie
    expect((await fetch(`${base}/`, { headers: { cookie }, redirect: "manual" })).status).toBe(200);

    // CLI login: start (the CLI), approve with an elevated scope ticked (the page), poll (the CLI)
    const started = await request(fetch, "POST", `${base}/v1/auth/cli-login`, { clientName: "laptop" });
    expect(started.ok).toBe(true);
    const { userCode, deviceCode, verificationUrl } = (started as { data: { userCode: string; deviceCode: string; verificationUrl: string } }).data;
    expect(new URL(verificationUrl).pathname).toBe("/cli-login");
    const approve = await api("POST", "/v1/auth/cli-login/approve", { userCode, scopes: [...defaultTokenScopes, "delete"], deny: false });
    expect(approve).toMatchObject({ ok: true, data: { status: "approved" } });
    const poll = await request(fetch, "POST", `${base}/v1/auth/cli-login/poll`, { deviceCode });
    expect(poll).toMatchObject({ ok: true, data: { status: "approved", token: { scopes: [...defaultTokenScopes, "delete"] } } });
    const missing = await api("POST", "/v1/auth/cli-login/approve", { userCode, scopes: [...defaultTokenScopes], deny: false });
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });

    // deny path
    const second = (await request(fetch, "POST", `${base}/v1/auth/cli-login`, { clientName: "other" })) as { data: { userCode: string; deviceCode: string } };
    expect(await api("POST", "/v1/auth/cli-login/approve", { userCode: second.data.userCode, scopes: [...defaultTokenScopes], deny: true }))
      .toMatchObject({ ok: true, data: { status: "denied" } });

    // a request that carries the cookie but not our origin is refused (what a page on another site would send)
    const cross = await request(f({ origin: "http://evil.example" }), "POST", "/v1/auth/sign-out");
    expect(cross).toMatchObject({ ok: false, error: { code: "forbidden" } });

    // sign-out with no body, as home.js sends it; then sign-in again, as login.js does
    expect(await api("POST", "/v1/auth/sign-out")).toMatchObject({ ok: true, data: { signedOut: true } });
    cookie = "";
    const bad = await api("POST", "/v1/auth/sign-in", { email: "owner@example.test", password: "wrong password here" });
    expect(bad).toMatchObject({ ok: false, error: { code: "invalid_credentials" } });
    expect(await api("POST", "/v1/auth/sign-in", { email: "owner@example.test", password: "correct horse battery" })).toMatchObject({ ok: true });
  });
});
