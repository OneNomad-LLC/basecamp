import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { faviconHref } from "@onenomad/schema/brand";
import { protectionSchema } from "@onenomad/schema/entities/protection";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { auditEvent, domain, environment, project, projectMember } from "../src/db/schema.ts";
import { protection as check, loadHostPolicies } from "../src/gate/protection.ts";
import type { GateInput } from "../src/gate/types.ts";
import { hashPassword } from "../src/auth/password.ts";
import { autoAddress } from "../src/proxy/address.ts";
import { setGateSecret } from "../src/proxy/caddy.ts";
import { COOKIE_NAME } from "../src/protection/sign.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp, TEST_BASE_URL, type Credentials } from "./app.ts";

// Deployment protection (task 10.2): the setting's routes, and the gate's check with the visitor's pages, against a real database. The proxy is not involved: the check is asked
// the way the gate asks it.
const t = withTestApp();
beforeEach(() => t.reset());
const dial = process.env["CAMP_SERVER_DIAL"];
afterEach(() => { setGateSecret(undefined); if (dial === undefined) delete process.env["CAMP_SERVER_DIAL"]; else process.env["CAMP_SERVER_DIAL"] = dial; });
const gateOn = () => { process.env["CAMP_SERVER_DIAL"] = "10.0.0.3:3000"; setGateSecret("secret"); };

const address = (branch?: string) => autoAddress({ appSlug: "web", projectSlug: "shop", serverIp: "203.0.113.10", ...(branch ? { previewBranch: branch } : {}) });

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: owner.organisationId, appId: s.app.id, kind: "preview", branch: "feat" });
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  const stranger = () => t.signedIn({ organisationId: owner.organisationId, isOwner: false }); // in the organisation, not a member of the project
  return { owner, s, member, stranger, preview: address("feat"), prod: address() };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const set = (as: Credentials, body: Record<string, unknown>, query: Record<string, string> = {}) => t.call(routes.protectionSet, { as, params: { project: "shop" }, body: body as never, query: query as never });
const get = (as: Credentials) => t.call(routes.protectionGet, { as, params: { project: "shop" } });

const ask = (host: string, over: Partial<GateInput> = {}) => check.check({ clientIp: "9.9.9.9", country: null, host, method: "GET", path: "/", url: "/", scheme: "https", userAgent: "ua", cookies: {}, ...over });
const reload = () => check.load(t.db);
const cookieOf = (res: { cookies: { name: string; value: string }[] }) => res.cookies.find((c) => c.name === COOKIE_NAME);
const inject = (url: string, host: string, headers: Record<string, string> = {}) => t.app.inject({ method: "GET", url, headers: { host, ...headers } });

describe("the setting", () => {
  it("is off for a project that has always existed, and a member may read it", async () => {
    const x = await seed();
    const viewer = await x.member("viewer");
    const res = await get(viewer);
    expect(res.statusCode).toBe(200);
    expect(protectionSchema.parse(res.json())).toMatchObject({ mode: "off", method: "signin", passwordSet: false, available: false, updatedAt: null });
  });

  it("is changed by a project admin only, and the change is audited without the password", async () => {
    gateOn();
    const x = await seed();
    expect((await set(await x.member("developer"), { mode: "previews" })).statusCode).toBe(403);
    const admin = await x.member("admin");
    const res = await set(admin, { mode: "all", method: "password", password: "correct horse battery" });
    expect(res.statusCode, res.body).toBe(200);
    expect(protectionSchema.parse(res.json())).toMatchObject({ mode: "all", method: "password", passwordSet: true, available: true });
    expect(res.body).not.toContain("correct horse");
    const [row] = await t.db.select().from(project).where(eq(project.id, x.s.project.id));
    expect(row!.protectionPasswordHash).toMatch(/^\$argon2id\$/);
    const events = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "protection.update"));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain("correct horse");
    expect(JSON.stringify(events[0])).not.toContain("argon2");
    expect(events[0]!.detail).toMatchObject({ changes: { mode: { from: "off", to: "all" }, method: { from: "signin", to: "password" } }, entryReplaced: true });
  });

  it("refuses to turn on when the server cannot enforce it, and the password method without a password", async () => {
    const x = await seed();
    const admin = await x.member("admin");
    const off = await set(admin, { mode: "previews" });
    expect(off.statusCode).toBe(409);
    expect(off.json().detail.reason).toBe("protection_unavailable");
    gateOn();
    const none = await set(admin, { mode: "previews", method: "password" });
    expect(none.statusCode).toBe(409);
    expect(none.json().detail.reason).toBe("protection_needs_password");
    expect((await set(admin, { password: "short" })).statusCode).toBe(400);
    expect((await set(admin, { mode: "previews", method: "signin" })).statusCode).toBe(200);
  });

  it("says what a dry run would do and changes nothing", async () => {
    gateOn();
    const x = await seed();
    const res = await set(x.owner, { mode: "all" }, { dryRun: "true" });
    expect(res.statusCode).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.summary).toContain("previews and production");
    expect(plan.warnings.join(" ")).toContain("Production");
    expect((await t.db.select().from(project).where(eq(project.id, x.s.project.id)))[0]!.protectionMode).toBe("off");
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "protection.update"))).toHaveLength(0);
  });

  it("starts previews protected by sign-in for a new project when the server can enforce it, and off when it cannot", async () => {
    const owner = await t.signedInOwner();
    const make = async (name: string) => (await t.db.select().from(project).where(eq(project.slug, ((await t.call(routes.projectsCreate, { as: owner, body: { name } })).json() as { slug: string }).slug)))[0]!;
    expect((await make("Before")).protectionMode).toBe("off");
    gateOn();
    const after = await make("After");
    expect(after).toMatchObject({ protectionMode: "previews", protectionMethod: "signin" });
  });
});

describe("which addresses are protected", () => {
  it("is every preview in `previews`, production too (and verified custom domains) in `all`, and none when off", async () => {
    const x = await seed();
    await t.db.insert(domain).values([
      { id: newId(idPrefixes.domain), organisationId: x.owner.organisationId, appId: x.s.app.id, hostname: "shop.example.com", status: "verified" },
      { id: newId(idPrefixes.domain), organisationId: x.owner.organisationId, appId: x.s.app.id, hostname: "pending.example.com", status: "pending" },
    ]);
    expect([...(await loadHostPolicies(t.db)).keys()]).toEqual([]);
    await t.db.update(project).set({ protectionMode: "previews" });
    expect([...(await loadHostPolicies(t.db)).keys()]).toEqual([x.preview]);
    await t.db.update(project).set({ protectionMode: "all" });
    expect([...(await loadHostPolicies(t.db)).keys()].sort()).toEqual([x.preview, x.prod, "shop.example.com"].sort());
  });

  it("treats a domain set to a branch as a preview address (11.2): protected in `previews`, and sent to sign in; production's domain only in `all`", async () => {
    const x = await seed();
    const row = (hostname: string, branch: string | null) => ({ id: newId(idPrefixes.domain), organisationId: x.owner.organisationId, appId: x.s.app.id, hostname, status: "verified" as const, branch });
    await t.db.insert(domain).values([row("shop.example.com", null), row("beta.example.com", "feat")]);
    await t.db.update(project).set({ protectionMode: "previews" });
    gateOn();
    await reload();
    const policies = await loadHostPolicies(t.db);
    expect([...policies.keys()].sort()).toEqual([x.preview, "beta.example.com"].sort());
    expect(policies.get("beta.example.com")?.scope).toBe("preview");
    expect(ask("shop.example.com")).toEqual({ pass: true });
    expect(ask("beta.example.com")).toMatchObject({ pass: false, status: 302 });
    await t.db.update(project).set({ protectionMode: "all" });
    const all = await loadHostPolicies(t.db);
    expect(all.get("shop.example.com")?.scope).toBe("production");
    expect(all.get("beta.example.com")?.scope).toBe("preview");
    await t.db.update(project).set({ protectionMode: "off" });
    expect([...(await loadHostPolicies(t.db)).keys()]).toEqual([]);
  });

  it("never gives an exact domain of an unprotected project the policy of another project's wildcard (11.4)", async () => {
    const x = await seed();
    const blog = await seedDeployable(t.db, x.owner.organisationId, { projectSlug: "blog", appSlug: "web" });
    const verified = (appId: string, hostname: string) => ({ id: newId(idPrefixes.domain), organisationId: x.owner.organisationId, appId, hostname, status: "verified" as const });
    await t.db.insert(domain).values([verified(x.s.app.id, "*.example.com"), verified(blog.app.id, "blog.example.com")]);
    await t.db.update(project).set({ protectionMode: "all" }).where(eq(project.id, x.s.project.id));
    gateOn();
    await reload();
    expect(ask("other.example.com")).toMatchObject({ pass: false, status: 302 }); // under the wildcard of the protected project
    expect(ask("blog.example.com")).toEqual({ pass: true }); // its own domain, its own project's policy: none
    expect(check.applies("blog.example.com")).toBe(false);
  });

  it("reports the apps that have a protected address, so only they are gated", async () => {
    const x = await seed();
    expect(await reload()).toEqual(new Set());
    await t.db.update(project).set({ protectionMode: "previews" });
    expect(await reload()).toEqual(new Set([x.s.app.id]));
  });
});

describe("the check, and signing in as a project member", () => {
  it("lets a production address through under `previews` and sends a visitor to a preview to sign in", async () => {
    const x = await seed();
    await t.db.update(project).set({ protectionMode: "previews" });
    await reload();
    expect(ask(x.prod)).toEqual({ pass: true });
    const r = await ask(x.preview, { url: "/docs?a=1" });
    expect(r).toMatchObject({ pass: false, status: 302 });
    const location = new URL((r as unknown as { headers: { location: string } }).headers.location);
    expect(location.origin).toBe(TEST_BASE_URL);
    expect(location.pathname).toBe("/protection/hop");
    expect(Object.fromEntries(location.searchParams)).toEqual({ host: x.preview, scheme: "https", to: "/docs?a=1" });
    expect(await ask(x.preview, { method: "POST" })).toMatchObject({ pass: false, status: 401 });
    expect(await ask("not-ours.example.com")).toEqual({ pass: true });
  });

  it("sends a non-member away, lets a member (and the owner) in, and the cookie then passes the check on that address only", async () => {
    const x = await seed();
    await t.db.update(project).set({ protectionMode: "previews" });
    await reload();
    const hop = `/protection/hop?host=${x.preview}&scheme=https&to=${encodeURIComponent("/docs?a=1")}`;

    expect((await t.app.inject({ method: "GET", url: hop })).headers.location).toBe(`/login?next=${encodeURIComponent(hop)}`);
    const stranger = await x.stranger();
    const denied = await t.app.inject({ method: "GET", url: hop, headers: stranger.headers });
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toContain("not a member");
    expect(denied.body).toContain("circle");
    expect(denied.body).not.toContain("location=");

    for (const person of [await x.member("viewer"), x.owner]) {
      const hopped = await t.app.inject({ method: "GET", url: hop, headers: person.headers });
      expect(hopped.statusCode).toBe(302);
      const next = new URL(hopped.headers.location as string);
      expect(next.origin).toBe(`https://${x.preview}`);
      expect(next.pathname).toBe("/_basecamp/protection/callback");
      expect(next.searchParams.get("to")).toBe("/docs?a=1");

      const back = await inject(next.pathname + next.search, x.preview, { "x-forwarded-proto": "https" });
      expect(back.statusCode).toBe(302);
      expect(back.headers.location).toBe("/docs?a=1");
      const cookie = cookieOf(back)!;
      expect(cookie).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
      expect((cookie as { domain?: string }).domain).toBeUndefined(); // host-only
      expect(ask(x.preview, { cookies: { [COOKIE_NAME]: cookie.value } })).toEqual({ pass: true });
      // the same cookie means nothing on another address, even of the same project
      await t.db.update(project).set({ protectionMode: "all" });
      await reload();
      expect(await ask(x.prod, { cookies: { [COOKIE_NAME]: cookie.value } })).toMatchObject({ pass: false, status: 302 });
      await t.db.update(project).set({ protectionMode: "previews" });
      await reload();
      // and the code is good once
      expect((await inject(next.pathname + next.search, x.preview)).statusCode).toBe(403);
    }
  });

  it("will not send a code to an address that is not a protected one, or take a code made for another", async () => {
    const x = await seed();
    await t.db.update(project).set({ protectionMode: "previews" });
    await reload();
    const owner = x.owner.headers;
    const evil = await t.app.inject({ method: "GET", url: `/protection/hop?host=evil.example.com&scheme=https&to=/`, headers: owner });
    expect(evil.statusCode).toBe(404);
    expect(evil.headers.location).toBeUndefined();
    const other = await t.app.inject({ method: "GET", url: `/protection/hop?host=${x.prod}&scheme=https&to=/`, headers: owner });
    expect(other.statusCode).toBe(404); // production is not protected under `previews`
    const hopped = await t.app.inject({ method: "GET", url: `/protection/hop?host=${x.preview}&scheme=https&to=//evil.example.com`, headers: owner });
    expect(new URL(hopped.headers.location as string).searchParams.get("to")).toBe("/");
    const code = new URL(hopped.headers.location as string).searchParams.get("code")!;
    await t.db.update(project).set({ protectionMode: "all" });
    await reload();
    expect((await inject(`/_basecamp/protection/callback?code=${encodeURIComponent(code)}`, x.prod)).statusCode).toBe(403);
    expect((await inject(`/_basecamp/protection/callback?code=garbage`, x.preview)).statusCode).toBe(403);
    expect((await inject(`/_basecamp/protection/callback`, "evil.example.com")).statusCode).toBe(404);
  });
});

describe("the shared password", () => {
  async function protectedByPassword(x: Seeded, password = "open sesame now") {
    await t.db.update(project).set({ protectionMode: "previews", protectionMethod: "password", protectionPasswordHash: await hashPassword(password) });
    await reload();
  }
  const post = (host: string, form: string, ip = "198.51.100.7") => t.app.inject({ method: "POST", url: "/_basecamp/protection/password", remoteAddress: ip, headers: { host, "content-type": "application/x-www-form-urlencoded" }, payload: form });

  it("shows its page, refuses a wrong password with a red exclamation, and lets the right one in", async () => {
    const x = await seed();
    await protectedByPassword(x);
    const r = await ask(x.preview, { url: "/pricing" });
    expect((r as unknown as { headers: { location: string } }).headers.location).toBe("/_basecamp/protection/password?to=%2Fpricing");

    const page = await inject("/_basecamp/protection/password?to=%2Fpricing", x.preview);
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(page.headers["content-security-policy"]).toContain("img-src data:"); // the favicon, and nothing else
    expect(page.body).toContain(`<link rel="icon" type="image/svg+xml" href="${faviconHref}">`);
    expect(page.body).toContain('type="password"');
    expect(page.body).toContain('name="to" value="/pricing"');

    const wrong = await post(x.preview, "password=nope&to=%2Fpricing");
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).toContain("That password is not right.");
    expect(wrong.body).toContain('<circle cx="12" cy="12" r="10"/>'); // circle-alert, never an X
    expect(cookieOf(wrong)).toBeUndefined();

    const right = await post(x.preview, "password=open+sesame+now&to=%2Fpricing");
    expect(right.statusCode).toBe(302);
    expect(right.headers.location).toBe("/pricing");
    const cookie = cookieOf(right)!;
    expect(ask(x.preview, { cookies: { [COOKIE_NAME]: cookie.value } })).toEqual({ pass: true });

    // a new password, or another method, signs everyone out
    await t.db.update(project).set({ protectionPasswordHash: await hashPassword("a different one") });
    await reload();
    expect(await ask(x.preview, { cookies: { [COOKIE_NAME]: cookie.value } })).toMatchObject({ pass: false, status: 302 });
  });

  it("limits the attempts from one address, and another address is not held up by it", async () => {
    const x = await seed();
    await protectedByPassword(x);
    for (let i = 0; i < 10; i++) expect((await post(x.preview, "password=wrong")).statusCode).toBe(401);
    const limited = await post(x.preview, "password=open+sesame+now");
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(cookieOf(limited)).toBeUndefined(); // even the right password is not taken while limited
    expect((await post(x.preview, "password=open+sesame+now", "198.51.100.8")).statusCode).toBe(302);
  });

  it("counts only the wrong passwords: a shared address can sign in many times with the right one", async () => {
    const x = await seed();
    await protectedByPassword(x);
    for (let i = 0; i < 25; i++) expect((await post(x.preview, "password=open+sesame+now")).statusCode, `sign-in ${i}`).toBe(302);
    // The right ones used none of the ten failures it is allowed.
    for (let i = 0; i < 10; i++) expect((await post(x.preview, "password=wrong")).statusCode).toBe(401);
    expect((await post(x.preview, "password=open+sesame+now")).statusCode).toBe(429);
  });

  it("lets only ten of many parallel wrong guesses reach the password check, and one IPv6 /64 is one visitor", async () => {
    const x = await seed();
    await protectedByPassword(x);
    const codes = (await Promise.all(Array.from({ length: 30 }, (_, i) => post(x.preview, "password=wrong", `2001:db8:1:2:${i}::1`)))).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401)).toHaveLength(10);
    expect(codes.filter((c) => c === 429)).toHaveLength(20);
  });

  it("does not open for an address protected by sign-in, or an unprotected one", async () => {
    const x = await seed();
    await t.db.update(project).set({ protectionMode: "previews", protectionMethod: "signin" });
    await reload();
    expect((await post(x.preview, "password=x")).statusCode).toBe(404);
    expect((await inject("/_basecamp/protection/password", x.prod)).statusCode).toBe(404);
  });
});
