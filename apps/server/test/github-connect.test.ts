import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { routes } from "@onenomad/schema/routes/registry";
import { decrypt } from "../src/crypto.ts";
import { auditEvent, gitConnection, gitInstallation, githubManifestState } from "../src/db/schema.ts";
import { githubClient } from "../src/github/client.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { seedProject } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { startFakeGitHub } from "./fake-github.ts";

// Connect GitHub (task 2.7) against the fake GitHub: the manifest flow from start to remove, as the browser does it.

const fake = await startFakeGitHub();
afterAll(() => fake.close());

const PUBLIC = "https://nomad.test";
const t = withTestApp({ config: { publicBaseUrl: PUBLIC, cookie: cookieSettings(PUBLIC), githubWebUrl: fake.url, githubApiUrl: fake.url } });
beforeEach(() => t.reset());

const asPerson = (u: SignedIn): Credentials => ({ ...u, headers: { cookie: u.cookie, origin: PUBLIC } });
const get = (url: string, u?: SignedIn) => t.app.inject({ method: "GET", url, headers: u ? asPerson(u).headers : {} });
const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };

/** What GitHub's own pages do: a form POST that answers with a redirect, or a GET that redirects. Not followed automatically, so each hop is seen. */
async function hop(url: string, form?: Record<string, string>): Promise<string> {
  const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
  expect(res.status, url).toBe(302);
  return res.headers.get("location")!;
}

async function start(owner: SignedIn, body: { organisation?: string } = {}) {
  const res = await t.call(routes.githubManifestStart, { as: asPerson(owner), body });
  return { res, body: res.json() as { postUrl: string; manifest: Record<string, unknown>; state: string; formField: string } };
}

/** The whole flow: start, the browser's POST to GitHub, the callback, the install page, the setup address. */
async function connect(owner: SignedIn, opts: { organisation?: string; installation?: { repositories?: string[] } } = {}) {
  const s = await start(owner, { organisation: opts.organisation });
  expect(s.res.statusCode, s.res.body).toBe(200);
  const callback = await hop(s.body.postUrl, { [s.body.formField]: JSON.stringify(s.body.manifest) });
  const toInstall = await get(pathOf(callback), owner);
  expect(toInstall.statusCode, toInstall.body).toBe(302);
  const installPage = toInstall.headers.location as string;
  const slug = installPage.split("/apps/")[1]!.split("/")[0]!;
  const setup = await hop(installPage + (opts.installation?.repositories ? `${installPage.includes("?") ? "&" : "?"}repositories=${opts.installation.repositories.join(",")}` : ""));
  const done = await get(pathOf(setup), owner);
  return { start: s.body, installPage, slug, setupResult: done };
}

describe("the flow, start to remove", () => {
  it("registers the app, installs it, lists repositories, and removes the connection", async () => {
    const owner = await t.signedInOwner();
    fake.addRepository({ fullName: "fake-user/site", files: { "index.html": "hi" } });
    fake.addRepository({ fullName: "someone-else/hidden", files: { "a": "b" } });

    const c = await connect(owner);
    const m = c.start.manifest as { name: string };
    // The manifest: a name GitHub accepts, this server's addresses, and the permissions the SOW lists.
    expect(String(m.name).length).toBeLessThanOrEqual(34);
    expect(m.name).toContain("Nomad Basecamp");
    expect(m).toMatchObject({
      url: PUBLIC, hook_attributes: { url: `${PUBLIC}/v1/github/webhook`, active: true }, redirect_url: `${PUBLIC}/v1/github/manifest/callback`,
      setup_url: `${PUBLIC}/v1/github/setup`, setup_on_update: true, public: true,
      default_permissions: { contents: "read", metadata: "read", statuses: "write", pull_requests: "write" }, default_events: ["push", "pull_request"],
    });
    expect(c.installPage.startsWith(`${fake.url}/apps/${c.slug}/installations/new?state=`)).toBe(true);
    expect(c.setupResult.statusCode).toBe(302);
    expect(c.setupResult.headers.location).toBe("/");

    const status = await t.call(routes.githubStatus, { as: asPerson(owner) });
    const body = status.json();
    expect(body).toMatchObject({ connected: true, needsHttps: false, connection: { slug: c.slug, htmlUrl: `${fake.url}/apps/${c.slug}`, webhookUrl: `${PUBLIC}/v1/github/webhook`, settingsUrl: `${fake.url}/settings/apps/${c.slug}`, installUrl: `${fake.url}/apps/${c.slug}/installations/new` } });
    expect(body.installations).toHaveLength(1);
    expect(body.installations[0]).toMatchObject({ account: { login: "fake-user", type: "User" }, repositorySelection: "all" });
    // Nothing secret in the status.
    const app = fake.app(c.slug);
    for (const secret of [app.clientSecret, app.webhookSecret, app.pem, app.pem.split("\n")[1]!]) expect(status.body).not.toContain(secret);

    const repos = await t.call(routes.githubRepositories, { as: asPerson(owner) });
    expect(repos.statusCode, repos.body).toBe(200);
    expect(repos.json().items).toEqual([expect.objectContaining({ fullName: "fake-user/site", private: expect.any(Boolean), defaultBranch: "main", installationId: body.installations[0].installationId })]);

    const removed = await t.call(routes.githubDisconnect, { as: asPerson(owner) });
    expect(removed.json()).toMatchObject({ deleted: true, settingsUrl: `${fake.url}/settings/apps/${c.slug}` });
    expect(removed.json().note).toContain("delete it there");
    expect(await t.db.select().from(gitConnection)).toHaveLength(0);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
    expect((await t.call(routes.githubStatus, { as: asPerson(owner) })).json()).toMatchObject({ connected: false, connection: null, installations: [] });
    const gone = await t.call(routes.githubRepositories, { as: asPerson(owner) });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().detail.reason).toBe("github_not_connected");
    expect((await t.call(routes.githubDisconnect, { as: asPerson(owner) })).statusCode).toBe(404);

    // Connecting again after a removal is allowed (GitHub gives the second app another name).
    const again = await connect(owner);
    expect(again.setupResult.statusCode).toBe(302);
    expect((await t.call(routes.githubStatus, { as: asPerson(owner) })).json().connected).toBe(true);
  });

  it("registers under an organisation, and lists only the repositories an installation selects", async () => {
    const owner = await t.signedInOwner();
    fake.addRepository({ fullName: "acme/one", files: { a: "1" } });
    fake.addRepository({ fullName: "acme/two", files: { a: "2" } });
    const c = await connect(owner, { organisation: "acme", installation: { repositories: ["acme/two"] } });
    expect(c.start.postUrl).toContain(`${fake.url}/organizations/acme/settings/apps/new?state=`);
    const status = (await t.call(routes.githubStatus, { as: asPerson(owner) })).json();
    expect(status.connection.settingsUrl).toBe(`${fake.url}/organizations/acme/settings/apps/${c.slug}`);
    expect(status.installations[0].repositorySelection).toBe("selected");
    const repos = (await t.call(routes.githubRepositories, { as: asPerson(owner) })).json();
    expect(repos.items.map((r: { fullName: string }) => r.fullName)).toEqual(["acme/two"]);
  });

  it("keeps every secret encrypted at rest, and the audit trail never holds one", async () => {
    const owner = await t.signedInOwner();
    const c = await connect(owner);
    const app = fake.app(c.slug);
    const [row] = await t.db.select().from(gitConnection);
    expect(row).toMatchObject({ githubAppId: String(app.id), slug: c.slug, clientId: app.clientId });
    for (const [stored, plain] of [[row!.clientSecret, app.clientSecret], [row!.webhookSecret, app.webhookSecret], [row!.privateKey, app.pem]] as const) {
      expect(stored).toMatch(/^v1:/);
      expect(stored).not.toContain(plain);
      expect(decrypt(stored, t.deps.key)).toBe(plain);
    }
    const audit = await t.db.select().from(auditEvent);
    expect(audit.map((a) => a.action).filter((a) => a.startsWith("github.")).sort()).toEqual(["github.connect", "github.connect_start", "github.install"]);
    const dump = JSON.stringify(audit);
    for (const secret of [app.clientSecret, app.webhookSecret, app.pem.split("\n")[1]!]) expect(dump).not.toContain(secret);
    await t.call(routes.githubDisconnect, { as: asPerson(owner) });
    expect((await t.db.select().from(auditEvent)).map((a) => a.action)).toContain("github.disconnect");
  });

  it("refuses a second connection while one exists, and answers dry runs without changing anything", async () => {
    const owner = await t.signedInOwner();
    expect((await t.call(routes.githubManifestStart, { as: asPerson(owner), body: {}, query: { dryRun: true } })).json().dryRun).toBe(true);
    expect(await t.db.select().from(githubManifestState)).toHaveLength(0);
    await connect(owner);
    const second = await start(owner);
    expect(second.res.statusCode).toBe(409);
    expect(second.res.json().detail.reason).toBe("github_connected");
    const dry = await t.call(routes.githubDisconnect, { as: asPerson(owner), query: { dryRun: true } });
    expect(dry.json().dryRun).toBe(true);
    expect(await t.db.select().from(gitConnection)).toHaveLength(1);
  });
});

/** A state for an install, as the dashboard's "Install on another account or organisation" gets it. */
async function installState(who: SignedIn): Promise<string> {
  const res = await t.call(routes.githubInstallStart, { as: asPerson(who), body: {} });
  expect(res.statusCode, res.body).toBe(200);
  return new URL(res.json().installUrl).searchParams.get("state")!;
}

describe("which installations are recorded", () => {
  const installOf = (slug: string) => `${fake.url}/apps/${slug}/installations/new`;
  /** GitHub's install page, as the person's browser meets it: it hands the state back at the setup address. */
  const setupWith = async (slug: string, state: string | undefined, who: SignedIn, extra = "") => {
    const q = [state ? `state=${encodeURIComponent(state)}` : "", extra].filter(Boolean).join("&");
    const setup = await hop(`${installOf(slug)}${q ? `?${q}` : ""}`);
    return get(pathOf(setup), who);
  };
  const connected = async () => {
    const owner = await t.signedInOwner();
    const c = await connect(owner);
    await t.db.delete(gitInstallation);
    return { owner, slug: c.slug };
  };

  it("records an install finished through the setup page with a state Basecamp issued, and returns to next", async () => {
    const { owner, slug } = await connected();
    const issued = (await t.call(routes.githubInstallStart, { as: asPerson(owner), body: { next: "/new" } })).json();
    expect(issued.installUrl).toMatch(new RegExp(`^${installOf(slug)}\\?state=`));
    expect(issued.note).toContain("Make public");
    const res = await setupWith(slug, new URL(issued.installUrl).searchParams.get("state")!, owner);
    expect(res.statusCode, res.body).toBe(302);
    expect(res.headers.location).toBe("/new");
    expect(await t.db.select().from(gitInstallation)).toEqual([expect.objectContaining({ accountLogin: "fake-user" })]);
    expect((await t.db.select().from(auditEvent)).map((a) => a.action)).toContain("github.install_start");
  });

  it("an organisation's install appears in the repository list", async () => {
    const { owner, slug } = await connected();
    fake.addRepository({ fullName: "acme/org-install", files: { a: "1" } });
    const res = await setupWith(slug, await installState(owner), owner, "account=acme&type=Organization");
    expect(res.statusCode, res.body).toBe(302);
    expect(await t.db.select().from(gitInstallation)).toEqual([expect.objectContaining({ accountLogin: "acme", accountType: "Organization" })]);
    const repos = (await t.call(routes.githubRepositories, { as: asPerson(owner) })).json();
    expect(repos.items.map((r: { fullName: string }) => r.fullName)).toContain("acme/org-install");
  });

  it("records nothing without a state, with one never issued, or with a manifest state", async () => {
    const { owner, slug } = await connected();
    const manifest = await start(owner).catch(() => undefined);
    for (const state of [undefined, "made-up", manifest?.body.state ?? "manifest"]) {
      const res = await setupWith(slug, state, owner);
      expect(res.statusCode, String(state)).toBe(400);
      expect(res.body).toContain("not recorded");
    }
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("a state works once", async () => {
    const { owner, slug } = await connected();
    const state = await installState(owner);
    expect((await setupWith(slug, state, owner)).statusCode).toBe(302);
    await t.db.delete(gitInstallation);
    expect((await setupWith(slug, state, owner)).statusCode).toBe(400);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("an expired state records nothing", async () => {
    const { owner, slug } = await connected();
    const state = await installState(owner);
    await t.db.update(githubManifestState).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await setupWith(slug, state, owner)).statusCode).toBe(400);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("a state belongs to the person it was issued to", async () => {
    const { owner, slug } = await connected();
    const state = await installState(owner);
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: true });
    expect((await setupWith(slug, state, other)).statusCode).toBe(400);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("a person who is neither the owner nor an admin cannot issue a state or finish an install", async () => {
    const { owner, slug } = await connected();
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.githubInstallStart, { as: asPerson(member), body: {} })).statusCode).toBe(403);
    const res = await setupWith(slug, await installState(owner), member);
    expect(res.statusCode).toBe(403);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("a signed-out browser is sent to sign in, and nothing is recorded", async () => {
    const { owner, slug } = await connected();
    const setup = await hop(`${installOf(slug)}?state=${encodeURIComponent(await installState(owner))}`);
    const res = await get(pathOf(setup));
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain("/login");
    expect(await t.db.select().from(gitInstallation)).toHaveLength(0);
  });

  it("answers 404 when GitHub is not connected, for a dry run too", async () => {
    const owner = await t.signedInOwner();
    expect((await t.call(routes.githubInstallStart, { as: asPerson(owner), body: {} })).statusCode).toBe(404);
    expect((await t.call(routes.githubInstallStart, { as: asPerson(owner), body: {}, query: { dryRun: true } })).statusCode).toBe(404);
  });
});

describe("the state", () => {
  const code = async (owner: SignedIn) => {
    const s = await start(owner);
    const callback = await hop(s.body.postUrl, { manifest: JSON.stringify(s.body.manifest) });
    return { s: s.body, path: pathOf(callback), code: new URL(callback).searchParams.get("code")! };
  };

  it("refuses a state this server never gave, before asking GitHub for anything", async () => {
    const owner = await t.signedInOwner();
    const res = await get("/v1/github/manifest/callback?code=abc&state=not-a-state", owner);
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("already used");
    expect(await t.db.select().from(gitConnection)).toHaveLength(0);
  });

  it("works once: the same callback again is refused", async () => {
    const owner = await t.signedInOwner();
    const c = await code(owner);
    expect((await get(c.path, owner)).statusCode).toBe(302);
    // The manifest state is gone; what is left is the install state the callback issued for the install page.
    expect(await t.db.select().from(githubManifestState)).toHaveLength(1);
    const again = await get(c.path, owner);
    expect(again.statusCode).toBe(400);
    expect(await t.db.select().from(gitConnection)).toHaveLength(1);
  });

  it("stops working after it expires", async () => {
    const owner = await t.signedInOwner();
    const c = await code(owner);
    await t.db.update(githubManifestState).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await get(c.path, owner)).statusCode).toBe(400);
    expect(await t.db.select().from(gitConnection)).toHaveLength(0);
  });

  it("belongs to the owner it was given to", async () => {
    const owner = await t.signedInOwner();
    const c = await code(owner);
    // Another person in the same organisation who is also an owner: not the one the state was bound to.
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: true });
    expect((await get(c.path, other)).statusCode).toBe(400);
    expect(await t.db.select().from(gitConnection)).toHaveLength(0);
  });

  it("sends a signed-out browser to sign in and back to the same address", async () => {
    const res = await get("/v1/github/manifest/callback?code=a&state=b");
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`/login?next=${encodeURIComponent("/v1/github/manifest/callback?code=a&state=b")}`);
  });
});

describe("the setup address", () => {
  it("records only an installation GitHub lists for the app, not whatever the query string says", async () => {
    const owner = await t.signedInOwner();
    await connect(owner);
    const res = await get(`/v1/github/setup?installation_id=987654&state=${await installState(owner)}`, owner);
    expect(res.statusCode).toBe(502);
    expect(res.body).toContain("does not list that installation");
    expect(await t.db.select().from(gitInstallation)).toHaveLength(1);
    expect((await get("/v1/github/setup?installation_id=abc", owner)).statusCode).toBe(400);
  });

  it("records an update of the same installation once, not twice", async () => {
    const owner = await t.signedInOwner();
    const c = await connect(owner);
    const [i] = await t.db.select().from(gitInstallation);
    const update = await get(`/v1/github/setup?installation_id=${i!.installationId}&setup_action=update&state=${await installState(owner)}`, owner);
    expect(update.statusCode).toBe(302);
    expect(await t.db.select().from(gitInstallation)).toHaveLength(1);
    expect(c.slug).toBeTruthy();
  });
});

describe("https", () => {
  it("refuses to start without an https public address, and says what to do", async () => {
    const owner = await t.signedInOwner();
    const config = t.deps.config;
    const was = config.publicBaseUrl;
    config.publicBaseUrl = "http://203.0.113.10";
    // The browser's own Origin is now this address.
    const as = { ...owner, headers: { cookie: owner.cookie, origin: config.publicBaseUrl } };
    try {
      const s = await t.call(routes.githubManifestStart, { as, body: {} });
      expect(s.statusCode).toBe(422);
      expect(s.json()).toMatchObject({ code: "github_needs_https" });
      expect(s.json().hint).toContain("https://");
      expect((await t.call(routes.githubManifestStart, { as, body: {}, query: { dryRun: true } })).statusCode).toBe(422);
      expect((await t.app.inject({ method: "GET", url: "/github/connect", headers: as.headers })).statusCode).toBe(422);
      expect((await t.call(routes.githubStatus, { as })).json().needsHttps).toBe(true);
      expect(await t.db.select().from(githubManifestState)).toHaveLength(0);
    } finally {
      config.publicBaseUrl = was;
    }
  });
});

describe("who may do what", () => {
  it("connecting and removing are the owner's alone; a token cannot do either", async () => {
    const owner = await t.signedInOwner();
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    for (const res of [
      await t.call(routes.githubManifestStart, { as: asPerson(member), body: {} }),
      await t.call(routes.githubDisconnect, { as: asPerson(member) }),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toMatchObject({ reason: "owner_only" });
    }
    const token = await t.tokenFor(owner);
    for (const res of [await t.call(routes.githubManifestStart, { as: token, body: {} }), await t.call(routes.githubDisconnect, { as: token })]) {
      expect(res.statusCode).toBe(403);
      expect(res.json().detail).toMatchObject({ reason: "person_only" });
    }
    expect((await t.call(routes.githubManifestStart, { body: {} })).statusCode).toBe(401);
    expect(await t.db.select().from(githubManifestState)).toHaveLength(0);
  });

  it("owners and project admins list repositories; viewers, developers and people with no project do not", async () => {
    const owner = await t.signedInOwner();
    fake.addRepository({ fullName: "fake-user/lists", files: { a: "1" } });
    await connect(owner);
    const person = async (role?: "viewer" | "developer" | "admin") => {
      const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
      if (role) await seedProject(t.db, owner.organisationId, { member: { userId: u.userId, role } });
      return u;
    };
    const list = (u: SignedIn) => t.call(routes.githubRepositories, { as: asPerson(u) });
    expect((await list(owner)).statusCode).toBe(200);
    expect((await list(await person("admin"))).statusCode).toBe(200);
    for (const role of ["viewer", "developer", undefined] as const) {
      const res = await list(await person(role));
      expect(res.statusCode, String(role)).toBe(403);
      expect(res.json().detail).toMatchObject({ reason: "role_too_low", needs: "admin" });
    }
    // A token limited to some projects reads nothing organisation-wide, the owner's too.
    expect((await t.call(routes.githubRepositories, { as: await t.tokenFor(owner) })).statusCode).toBe(200);
    expect((await t.call(routes.githubRepositories, { as: await t.tokenFor(owner, { projectIds: [] }) })).statusCode).toBe(403);
    // The status is for anyone signed in, and shows no secret.
    expect((await t.call(routes.githubStatus, { as: asPerson(await person("viewer")) })).statusCode).toBe(200);
    expect((await t.call(routes.githubStatus, {})).statusCode).toBe(401);
    expect((await t.call(routes.githubRepositories, {})).statusCode).toBe(401);
  });
});

describe("the page that sends the manifest", () => {
  it("auto-submits a form to GitHub for the signed-in owner, and the CSP lets it", async () => {
    const owner = await t.signedInOwner();
    const res = await get("/github/connect?org=acme", owner);
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(new RegExp(`<form id="manifest-form" method="post" action="${fake.url}/organizations/acme/settings/apps/new\\?state=[\\w-]+"`));
    expect(res.body).toContain('name="manifest"');
    expect(res.body).toContain('src="/_plain/github-connect.js"');
    expect(res.body).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(String(res.headers["content-security-policy"])).toContain(`form-action 'self' ${fake.url}`);
    expect((await get("/_plain/github-connect.js")).body).toContain(".submit()");
    // The same page the form on it posts to GitHub works: its manifest is the one the API gives.
    const manifest = JSON.parse(res.body.match(/name="manifest" value="([^"]*)"/)![1]!.replaceAll("&#34;", '"'));
    expect(manifest.redirect_url).toBe(`${PUBLIC}/v1/github/manifest/callback`);
    expect((await get("/github/connect?org=-bad-", owner)).statusCode).toBe(400);
  });

  it("is the owner's: a signed-out browser signs in first, another person is told no", async () => {
    const owner = await t.signedInOwner();
    expect((await get("/github/connect")).headers.location).toBe(`/login?next=${encodeURIComponent("/github/connect")}`);
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const res = await get("/github/connect", member);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain("Only the owner");
    expect(await t.db.select().from(githubManifestState)).toHaveLength(0);
  });
});

describe("the client other tasks use", () => {
  it("keeps an installation token until it expires, asks again after, and recovers from a revoked one", async () => {
    const owner = await t.signedInOwner();
    fake.addRepository({ fullName: "fake-user/tok", files: { a: "1" } });
    await connect(owner);
    const gh = await githubClient(t.deps, owner.organisationId);
    const [i] = await t.db.select().from(gitInstallation);
    const first = await gh.installationToken(i!.installationId);
    expect((await gh.installationToken(i!.installationId)).token).toBe(first.token);
    expect(first.expiresAt.getTime()).toBeGreaterThan(Date.now());
    // An hour on: a new token is asked for.
    const later = new Date(Date.now() + 3600_000 - 30_000);
    const gh2 = await githubClient({ ...t.deps, clock: () => later }, owner.organisationId);
    expect((await gh2.installationToken(i!.installationId)).token).not.toBe(first.token);
    // GitHub revoked every token early: the call fetches a fresh one and succeeds.
    fake.expireInstallationTokens();
    const repos = await gh.installation<{ repositories: { full_name: string }[] }>(i!.installationId, "GET", "/installation/repositories");
    expect(repos.repositories.map((r) => r.full_name)).toContain("fake-user/tok");
    expect(gh.webhookSecret()).toBe(fake.app(gh.slug).webhookSecret);
  });

  it("logs a GitHub failure by status and message only, never a key", async () => {
    const owner = await t.signedInOwner();
    await connect(owner);
    const app = fake.app((await t.db.select().from(gitConnection))[0]!.slug);
    const lines: unknown[] = [];
    const deps = { ...t.deps, log: { warn: (o: Record<string, unknown>, m: string) => lines.push({ o, m }), error: (o: Record<string, unknown>, m: string) => lines.push({ o, m }) } };
    const gh = await githubClient(deps, owner.organisationId);
    await expect(gh.app("GET", "/nothing-here")).rejects.toMatchObject({ githubStatus: 404, error: { code: "github_error", status: 502 } });
    expect(lines).toHaveLength(1);
    expect((lines[0] as { o: { status: number } }).o.status).toBe(404);
    const dump = JSON.stringify(lines);
    for (const secret of [app.pem.split("\n")[1]!, app.clientSecret, app.webhookSecret, "Bearer", "eyJ"]) expect(dump).not.toContain(secret);
  });

  it("says GitHub is not connected, as a not_found with a reason", async () => {
    const owner = await t.signedInOwner();
    await expect(githubClient(t.deps, owner.organisationId)).rejects.toMatchObject({ error: { code: "not_found", detail: { reason: "github_not_connected" } } });
  });
});
