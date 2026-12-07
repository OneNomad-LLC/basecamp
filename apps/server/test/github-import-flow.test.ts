import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import { runBuild, imageTag } from "../src/build/build.job.ts";
import { pendingBucketsFor } from "../src/buckets/provision.job.ts";
import { decrypt } from "../src/crypto.ts";
import { app, auditEvent, bucket, deployment, envVar, job, project, projectMember, service, serviceAttachment } from "../src/db/schema.ts";
import { removeImage } from "../src/docker/images.ts";
import { runFetch } from "../src/github/fetch.job.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { readLogs } from "../src/logs/store.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { startFakeGitHub } from "./fake-github.ts";

// The API behind a Vercel-style "Import Git Repository" (task 2.14), against the fake GitHub: connecting returns to where it started, the repository
// list (newest push first, search, account filter, paging), branches, inspect, and the one import call that makes the project, the app and its
// variables before the first deploy is queued.

const fake = await startFakeGitHub();
afterAll(() => fake.close());

const PUBLIC = "https://nomad.test";
const t = withTestApp({ config: { publicBaseUrl: PUBLIC, cookie: cookieSettings(PUBLIC), githubWebUrl: fake.url, githubApiUrl: fake.url } });
beforeEach(() => t.reset());

const asPerson = (u: SignedIn): Credentials => ({ ...u, headers: { cookie: u.cookie, origin: PUBLIC } });
const hop = async (url: string, form?: Record<string, string>) => {
  const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
  expect(res.status, url).toBe(302);
  return res.headers.get("location")!;
};
const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };
const get = (url: string, u?: SignedIn) => t.app.inject({ method: "GET", url, headers: u ? asPerson(u).headers : {} });
const rnd = () => randomBytes(3).toString("hex");
const fixtures = resolve(import.meta.dirname, "../../../e2e/fixtures");
const DOCKERFILE = "FROM busybox\nEXPOSE 8080\nCMD [\"true\"]\n";

/** The manifest flow, and the install on `account` (GitHub's install page takes it as a query). `next` rides along as the real dashboard would send it. */
async function connect(owner: SignedIn, opts: { account?: string; next?: string } = {}) {
  const s = (await t.call(routes.githubManifestStart, { as: asPerson(owner), body: opts.next ? { next: opts.next } : {} })).json();
  const callback = await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) });
  const toInstall = await get(pathOf(callback), owner);
  expect(toInstall.statusCode, toInstall.body).toBe(302);
  const installPage = toInstall.headers.location as string;
  const slug = installPage.split("/apps/")[1]!.split("/")[0]!;
  const setup = await hop(`${installPage}${installPage.includes("?") ? "&" : "?"}account=${opts.account ?? "fake-user"}`);
  const done = await get(pathOf(setup), owner);
  return { slug, installPage, setup, done, installationId: fake.installations().at(-1)!.id };
}

/** Another account's installation of the already connected app, recorded the way GitHub's redirect does. */
async function addInstallation(owner: SignedIn, slug: string, account: string, type: "User" | "Organization", repositories?: string[]) {
  const inst = fake.install(slug, { account, accountType: type, ...(repositories ? { repositories } : {}) });
  const issued = (await t.call(routes.githubInstallStart, { as: asPerson(owner), body: {} })).json();
  const state = new URL(issued.installUrl).searchParams.get("state")!;
  expect((await get(`/v1/github/setup?installation_id=${inst.id}&state=${encodeURIComponent(state)}`, owner)).statusCode).toBe(302);
  return inst.id;
}

const repos = (as: SignedIn, query: Record<string, unknown> = {}) => t.call(routes.githubRepositories, { as: asPerson(as), query: query as never });
const names = (res: { json(): { items: { fullName: string }[] } }) => res.json().items.map((r) => r.fullName);

describe("coming back to where it started", () => {
  it("returns to `next` after GitHub's install screen: through the page, GitHub's redirects and the setup address", async () => {
    const owner = await t.signedInOwner();
    const page = await get("/github/connect?next=/new", owner);
    expect(page.statusCode, page.body).toBe(200);
    // The page is the manifest form for GitHub: what the browser posts is what the API's start gives for the same next.
    const action = /action="([^"]+)"/.exec(page.body)![1]!.replaceAll("&#38;", "&");
    const manifest = /name="manifest" value="([^"]*)"/.exec(page.body)![1]!.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
    const callback = await hop(action, { manifest });
    const installPage = (await get(pathOf(callback), owner)).headers.location as string;
    expect(new URL(installPage).searchParams.get("state")).toBeTruthy();
    const setup = await hop(installPage);
    const done = await get(pathOf(setup), owner);
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe("/new");
    expect((await t.call(routes.githubStatus, { as: asPerson(owner) })).json().installations).toHaveLength(1);
  });

  it("goes to `/` when nothing was asked for; a state that is not ours, was used, or is another person's records nothing", async () => {
    const owner = await t.signedInOwner();
    const c = await connect(owner);
    expect(c.done.headers.location).toBe("/");
    expect(new URL(c.installPage).searchParams.has("state")).toBe(true);

    const withNext = await get("/github/install?next=/new", owner);
    const token = new URL(withNext.headers.location as string).searchParams.get("state")!;
    const id = c.installationId;
    expect((await get(`/v1/github/setup?installation_id=${id}&state=${encodeURIComponent(token)}`, owner)).headers.location).toBe("/new");
    for (const bad of ["x", token, `${token.split(".")[0]}.AAAA`, "e30.AAAA"]) {
      expect((await get(`/v1/github/setup?installation_id=${id}&state=${encodeURIComponent(bad)}`, owner)).statusCode, bad).toBe(400);
    }
    const other = await t.signedIn({ organisationId: owner.organisationId, isOwner: true });
    const mine = new URL((await get("/github/install?next=/new", owner)).headers.location as string).searchParams.get("state")!;
    expect((await get(`/v1/github/setup?installation_id=${id}&state=${encodeURIComponent(mine)}`, other)).statusCode).toBe(400);
  });

  it.each(["//evil.example", "https://evil.example/x", "/\\evil.example", "evil", "/a\nb", "/\t/evil.example", `/${"a".repeat(400)}`])("refuses `next` = %j in the start route and the page, and writes no state", async (next) => {
    const owner = await t.signedInOwner();
    const start = await t.call(routes.githubManifestStart, { as: asPerson(owner), body: { next } as never });
    expect(start.statusCode).toBe(400);
    const page = await get(`/github/connect?next=${encodeURIComponent(next)}`, owner);
    expect(page.statusCode).toBe(400);
    expect(page.body).toContain("GitHub could not be connected");
  });

  it("accepts a path with a query, and a second click on Connect goes on to `next` instead of refusing", async () => {
    const owner = await t.signedInOwner();
    const first = await connect(owner, { next: "/new?from=a&b=c" });
    expect(first.done.headers.location).toBe("/new?from=a&b=c");
    const again = await get("/github/connect?next=/new", owner);
    expect(again.statusCode).toBe(302);
    expect(again.headers.location).toBe("/new");
  });

  it("a connected server with no installation yet goes from Connect to GitHub's install page, still bound for `next`", async () => {
    const owner = await t.signedInOwner();
    const s = (await t.call(routes.githubManifestStart, { as: asPerson(owner), body: {} })).json();
    await get(pathOf(await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) })), owner); // registered, never installed
    const res = await get("/github/connect?next=/new", owner);
    expect(res.statusCode).toBe(302);
    const to = new URL(res.headers.location as string);
    expect(to.pathname).toMatch(/^\/apps\/.+\/installations\/new$/);
    const done = await get(pathOf(await hop(to.toString())), owner);
    expect(done.headers.location).toBe("/new");
  });
});

describe("GET /github/install: add repositories or another account", () => {
  it("redirects the owner and a project admin to the app's install page on GitHub, with `next` riding along, and refuses the rest", async () => {
    const owner = await t.signedInOwner();
    const c = await connect(owner);
    const res = await get("/github/install?next=/new", owner);
    expect(res.statusCode).toBe(302);
    const to = new URL(res.headers.location as string);
    expect(`${to.origin}${to.pathname}`).toBe(`${fake.url}/apps/${c.slug}/installations/new`);
    expect(to.searchParams.get("state")).toBeTruthy();
    // GitHub then redirects to the setup address and on to `next`; the new account shows in the list.
    const back = await hop(`${to.toString()}&account=acme-${rnd()}`);
    expect(new URL(back).pathname).toBe("/v1/github/setup");
    expect(new URL(back).searchParams.get("state")).toBe(to.searchParams.get("state"));
    expect((await get("/github/install", owner)).headers.location).toMatch(new RegExp(`^${fake.url}/apps/${c.slug}/installations/new\\?state=`));

    const project1 = await seedProject(t.db, owner.organisationId);
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const dev = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: project1.id, userId: admin.userId, role: "admin" });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: project1.id, userId: dev.userId, role: "developer" });
    expect((await get("/github/install?next=/new", admin)).statusCode).toBe(302);
    const refused = await get("/github/install?next=/new", dev);
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toContain("GitHub could not be connected");
    expect((await get("/github/install?next=//evil.example", owner)).statusCode).toBe(400);
    expect((await get("/github/install")).headers.location).toMatch(/^\/login\?next=/);
  });

  it("is a page that says so when GitHub is not connected", async () => {
    const owner = await t.signedInOwner();
    const res = await get("/github/install", owner);
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain("not connected");
  });
});

describe("repositories", () => {
  /** A connected server whose installations are `fake-user` (as `account`) and one organisation. */
  async function world() {
    const owner = await t.signedInOwner();
    const user = `person-${rnd()}`;
    const org = `org-${rnd()}`;
    const c = await connect(owner, { account: user });
    const orgInstallation = await addInstallation(owner, c.slug, org, "Organization");
    return { owner, user, org, userInstallation: c.installationId, orgInstallation, slug: c.slug };
  }

  it("lists every installation's repositories, newest push first, with the owner, name, last push and installation", async () => {
    const { owner, user, org, userInstallation, orgInstallation } = await world();
    fake.addRepository({ fullName: `${user}/old`, files: { a: "1" }, pushedAt: "2026-01-01T00:00:00Z" });
    fake.addRepository({ fullName: `${org}/Middle`, files: { a: "1" }, pushedAt: "2026-02-01T00:00:00Z", ownerType: "Organization", private: false });
    fake.addRepository({ fullName: `${user}/newest`, files: { a: "1" }, pushedAt: "2026-03-01T00:00:00Z" });
    fake.addRepository({ fullName: `stranger-${rnd()}/hidden`, files: { a: "1" } });

    const res = await repos(owner);
    expect(res.statusCode, res.body).toBe(200);
    expect(names(res)).toEqual([`${user}/newest`, `${org}/Middle`, `${user}/old`]);
    expect(res.json().nextCursor).toBeNull();
    expect(res.json().items[1]).toMatchObject({
      fullName: `${org}/Middle`, name: "Middle", private: false, defaultBranch: "main", installationId: orgInstallation, pushedAt: "2026-02-01T00:00:00.000Z",
      owner: { login: org, type: "Organization", avatarUrl: expect.stringContaining(fake.url) }, htmlUrl: `${fake.url}/${org}/Middle`,
    });
    expect(res.json().items[0]).toMatchObject({ installationId: userInstallation, private: true, owner: { login: user, type: "User" } });

    // A push moves a repository to the top.
    fake.push(`${user}/old`, "main", { files: { b: "2" } });
    expect(names(await repos(owner))[0]).toBe(`${user}/old`);
  });

  it("searches the name in any case (not the owner), and keeps one account's with `installation`", async () => {
    const { owner, user, org, userInstallation, orgInstallation } = await world();
    fake.addRepository({ fullName: `${user}/Shop-Front`, files: { a: "1" } });
    fake.addRepository({ fullName: `${user}/blog`, files: { a: "1" } });
    fake.addRepository({ fullName: `${org}/shop-api`, files: { a: "1" } });
    expect((await repos(owner, { q: "SHOP" })).json().items.map((r: { name: string }) => r.name).sort()).toEqual(["Shop-Front", "shop-api"]);
    expect(names(await repos(owner, { q: "shop", installation: orgInstallation }))).toEqual([`${org}/shop-api`]);
    expect(names(await repos(owner, { installation: userInstallation })).sort()).toEqual([`${user}/Shop-Front`, `${user}/blog`]);
    expect(names(await repos(owner, { q: user }))).toEqual([]); // the owner's login is not searched
    expect(names(await repos(owner, { installation: 424242 }))).toEqual([]);
    expect((await repos(owner, { q: "" })).statusCode).toBe(400);
    expect((await repos(owner, { installation: "x" })).statusCode).toBe(400);
  });

  it("pages with a cursor, and refuses a cursor it did not give", async () => {
    const { owner, user } = await world();
    for (const n of [1, 2, 3, 4, 5]) fake.addRepository({ fullName: `${user}/r${n}`, files: { a: "1" }, pushedAt: `2026-0${n}-01T00:00:00Z` });
    const first = await repos(owner, { limit: 2 });
    expect(names(first)).toEqual([`${user}/r5`, `${user}/r4`]);
    const second = await repos(owner, { limit: 2, cursor: first.json().nextCursor });
    expect(names(second)).toEqual([`${user}/r3`, `${user}/r2`]);
    const third = await repos(owner, { limit: 2, cursor: second.json().nextCursor });
    expect(names(third)).toEqual([`${user}/r1`]);
    expect(third.json().nextCursor).toBeNull();
    expect((await repos(owner, { cursor: "abc" })).statusCode).toBe(400);
    expect((await repos(owner, { limit: 101 })).statusCode).toBe(400);
  });

  it("reads GitHub's pages when an account has more repositories than one page", async () => {
    const { owner, user } = await world();
    for (let n = 0; n < 105; n++) fake.addRepository({ fullName: `${user}/bulk${String(n).padStart(3, "0")}`, files: { a: "1" }, pushedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString() });
    const all = await repos(owner, { limit: 100 });
    expect(all.json().items).toHaveLength(100);
    expect(all.json().nextCursor).toBe("100");
    expect(names(await repos(owner, { limit: 100, cursor: "100" }))).toHaveLength(5);
  });

  it("keeps the installations' accounts in `githubStatus`: login, type, avatar and the settings page on GitHub", async () => {
    const { owner, user, org, userInstallation, orgInstallation } = await world();
    const status = (await t.call(routes.githubStatus, { as: asPerson(owner) })).json();
    expect(status.installations).toHaveLength(2);
    expect(status.installations.find((i: { installationId: number }) => i.installationId === userInstallation)).toMatchObject({
      account: { login: user, type: "User", avatarUrl: `${fake.url}/${user}.png` }, settingsUrl: `${fake.url}/settings/installations/${userInstallation}`,
    });
    expect(status.installations.find((i: { installationId: number }) => i.installationId === orgInstallation)).toMatchObject({
      account: { login: org, type: "Organization" }, settingsUrl: `${fake.url}/organizations/${org}/settings/installations/${orgInstallation}`,
    });
  });

  it("is for the owner and project admins; a developer and another organisation are refused", async () => {
    const { owner } = await world();
    const project1 = await seedProject(t.db, owner.organisationId);
    const dev = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: project1.id, userId: dev.userId, role: "developer" });
    expect((await repos(dev)).statusCode).toBe(403);
    expect((await repos(await t.signedInOwner())).json().detail.reason).toBe("github_not_connected");
  });
});

describe("branches and inspect", () => {
  async function world() {
    const owner = await t.signedInOwner();
    const user = `person-${rnd()}`;
    const c = await connect(owner, { account: user });
    return { owner, user, installationId: c.installationId };
  }
  const branches = (as: SignedIn, query: Record<string, unknown>) => t.call(routes.githubBranches, { as: asPerson(as), query: query as never });
  const inspect = (as: SignedIn, query: Record<string, unknown>) => t.call(routes.githubInspect, { as: asPerson(as), query: query as never });
  const pkg = (o: Record<string, unknown>) => JSON.stringify(o);

  it("lists the default branch first, then the rest by name, paged", async () => {
    const { owner, user, installationId } = await world();
    const full = `${user}/web`;
    fake.addRepository({ fullName: full, files: { a: "1" }, defaultBranch: "trunk" });
    for (const b of ["zeta", "alpha", "feature/x", "beta"]) fake.push(full, b, { create: true });
    const all = await branches(owner, { repository: full });
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json()).toEqual({
      items: [{ name: "trunk", default: true }, ...["alpha", "beta", "feature/x", "zeta"].map((name) => ({ name, default: false }))], nextCursor: null,
    });
    // A repository id of GitHub's naming works in any case, and with the installation named GitHub is asked once.
    expect((await branches(owner, { repository: full.toUpperCase().replace(user.toUpperCase(), user), installation: installationId })).statusCode).toBe(200);

    const first = await branches(owner, { repository: full, limit: 2 });
    expect(first.json().items.map((b: { name: string }) => b.name)).toEqual(["trunk", "alpha", "beta"]);
    expect(first.json().nextCursor).toBe("2");
    const second = await branches(owner, { repository: full, limit: 2, cursor: first.json().nextCursor });
    expect(second.json().items.map((b: { name: string }) => b.name)).toEqual(["feature/x"]); // the default branch is listed first, so its place in the order is skipped
    const third = await branches(owner, { repository: full, limit: 2, cursor: second.json().nextCursor });
    expect(third.json()).toEqual({ items: [{ name: "zeta", default: false }], nextCursor: null });
    expect((await branches(owner, { repository: full, cursor: "0" })).statusCode).toBe(400);
  });

  it("does not see a repository the app cannot reach, or an installation that is not this connection's", async () => {
    const { owner, user, installationId } = await world();
    fake.addRepository({ fullName: `${user}/web`, files: { a: "1" } });
    fake.addRepository({ fullName: `elsewhere-${rnd()}/secret`, files: { a: "1" } });
    const other = (await repos(owner, {})).json().items;
    expect(other).toHaveLength(1);
    for (const q of [{ repository: "nobody/nothing" }, { repository: "nobody/nothing", installation: installationId }, { repository: `${user}/web`, installation: 999999 }]) {
      const res = await branches(owner, q);
      expect(res.statusCode, JSON.stringify(q)).toBe(404);
      expect(res.json().detail.reason).toBe("repository_not_visible");
    }
    expect((await branches(owner, { repository: "noslash" })).statusCode).toBe(400);
    expect((await inspect(owner, { repository: "nobody/nothing" })).statusCode).toBe(404);
    expect((await branches(await t.signedIn({ organisationId: owner.organisationId, isOwner: false }), { repository: `${user}/web` })).statusCode).toBe(403);
  });

  it("inspects a Next.js app: framework, package manager, no commands to set, and the repository at the branch asked for", async () => {
    const { owner, user, installationId } = await world();
    const full = `${user}/shop`;
    fake.addRepository({ fullName: full, files: { "package.json": pkg({ dependencies: { next: "16.2.1" }, scripts: { build: "next build", start: "next start" } }), "pnpm-lock.yaml": "", "app/page.tsx": "x" } });
    fake.push(full, "express", { create: true, files: { "package.json": pkg({ dependencies: { express: "5" }, scripts: { start: "node server.js --port 8081" } }), "pnpm-lock.yaml": null, "package-lock.json": "{}" } });

    const res = await inspect(owner, { repository: full, installation: installationId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      repository: full, ref: "main", rootDirectory: ".", framework: "nextjs", frameworkName: "Next.js", rootDirectories: [], hasDockerfile: false, packageManager: "pnpm",
      installCommand: null, buildCommand: null, startCommand: null, port: null, truncated: false,
    });
    expect(res.json().notes.join(" ")).toMatch(/leave the commands empty/);

    const other = await inspect(owner, { repository: full, ref: "express" });
    expect(other.json()).toMatchObject({ ref: "express", framework: "node", frameworkName: "Node.js (Express)", packageManager: "npm", port: 8081 });
    expect((await inspect(owner, { repository: full, ref: "nope" })).json().detail.reason).toBe("branch_not_found");
  });

  it("inspects a monorepo: offers its apps as root directories and looks inside the one chosen", async () => {
    const { owner, user } = await world();
    const full = `${user}/mono`;
    fake.addRepository({ fullName: full, files: {
      "package.json": pkg({ private: true, workspaces: ["apps/*"] }), "pnpm-lock.yaml": "",
      "apps/web/package.json": pkg({ dependencies: { next: "16" } }), "apps/web/app/page.tsx": "x",
      "apps/admin/package.json": pkg({ devDependencies: { vite: "7" }, scripts: { build: "vite build" } }),
      "apps/api/Dockerfile": DOCKERFILE,
      "services/py/requirements.txt": "flask\n",
      "packages/ui/package.json": pkg({ name: "ui", main: "index.js" }),
    } });
    const top = (await inspect(owner, { repository: full })).json();
    expect(top.rootDirectories).toEqual([
      { path: "apps/admin", framework: "vite", frameworkName: "Vite" },
      { path: "apps/api", framework: "docker", frameworkName: "Dockerfile" },
      { path: "apps/web", framework: "nextjs", frameworkName: "Next.js" },
      { path: "services/py", framework: "python", frameworkName: "Python (Flask)" },
    ]);
    expect(top.framework).toBe("node"); // the top is a workspace root with nothing to start

    const api = (await inspect(owner, { repository: full, rootDirectory: "apps/api" })).json();
    expect(api).toMatchObject({ rootDirectory: "apps/api", framework: "docker", hasDockerfile: true, port: 8080 });
    expect((await inspect(owner, { repository: full, rootDirectory: "apps/web/" })).json()).toMatchObject({ rootDirectory: "apps/web", framework: "nextjs" });
    const missing = await inspect(owner, { repository: full, rootDirectory: "apps/nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().detail.reason).toBe("root_directory_not_found");
    expect((await inspect(owner, { repository: full, rootDirectory: "../x" })).statusCode).toBe(400);
  });

  it("says what the app needs around it: services from compose and dependencies, variables from the env example and the framework", async () => {
    const { owner, user } = await world();
    const full = `${user}/needs`;
    fake.addRepository({ fullName: full, files: {
      "package.json": pkg({ dependencies: { next: "16", pg: "8", ioredis: "5" } }), "pnpm-lock.yaml": "", "app/page.tsx": "x",
      "docker-compose.yml": "services:\n  db:\n    image: pgvector/pgvector:pg17\n  mail:\n    image: axllent/mailpit\n",
      ".env.example": "DATABASE_URL=postgres://x@localhost/x\nREDIS_URL=\nAUTH_SECRET=\nNEXT_PUBLIC_APP_URL=http://localhost:3000\nRESEND_API_KEY=\n",
    } });
    const res = (await inspect(owner, { repository: full })).json();
    expect(res.services).toMatchObject([{ kind: "postgres", variable: "DATABASE_URL", extensions: ["vector"] }, { kind: "redis", variable: "REDIS_URL", extensions: [] }]);
    expect(res.variables.map((v: { key: string; source: string }) => [v.key, v.source])).toEqual([
      ["AUTH_SECRET", "generate"], ["NEXT_PUBLIC_APP_URL", "appUrl"], ["RESEND_API_KEY", "provide"], ["NEXT_TELEMETRY_DISABLED", "default"],
    ]);
    expect(res.notes.join(" ")).toMatch(/mail catcher/);
    // A subfolder reads the top's compose file, not the top's env example or dependencies.
    expect((await inspect(owner, { repository: full, rootDirectory: "app" })).json()).toMatchObject({ services: [{ kind: "postgres", extensions: ["vector"] }], variables: [] });
  });

  it("inspects a repository with no files, and one whose file list GitHub cut short", async () => {
    const { owner, user } = await world();
    const empty = `${user}/empty`;
    fake.addRepository({ fullName: empty, files: {} });
    expect((await inspect(owner, { repository: empty })).json()).toMatchObject({ framework: "other", rootDirectories: [], truncated: false });

    const big = `${user}/big`;
    fake.addRepository({ fullName: big, files: { "package.json": pkg({ dependencies: { next: "16" } }), "apps/a/package.json": "{}", "apps/b/package.json": "{}" } });
    fake.limitTree(1);
    try {
      const res = (await inspect(owner, { repository: big })).json();
      expect(res.truncated).toBe(true);
      expect(res.notes.join(" ")).toMatch(/very large/);
      // A folder cannot be called missing when the list is partial.
      expect((await inspect(owner, { repository: big, rootDirectory: "apps/zzz" })).statusCode).toBe(200);
    } finally {
      fake.limitTree(null);
    }
  });
});

describe("one call to import: project, app, build settings, variables, first deploy", () => {
  // Random per run: Docker caches a step by its arguments, and a cached step prints nothing.
  const PLAIN = `plain-value-${randomBytes(4).toString("hex")}`;
  const SECRET = `very-secret-value-${randomBytes(4).toString("hex")}`;

  async function world() {
    const owner = await t.signedInOwner();
    await seedServer(t.db, owner.organisationId);
    const user = `person-${rnd()}`;
    await connect(owner, { account: user });
    return { owner, user };
  }
  const importProject = (as: SignedIn, body: Record<string, unknown>, query: Record<string, string> = {}) =>
    t.call(routes.projectsImport, { as: asPerson(as), body: body as never, query: query as never });
  const importApp = (as: SignedIn, projectRef: string, body: Record<string, unknown>) =>
    t.call(routes.appsImport, { as: asPerson(as), params: { project: projectRef }, body: body as never });
  const never = new AbortController().signal;
  const images: string[] = [];
  afterAll(async () => { for (const i of images) await removeImage(i, { force: true }).catch(() => undefined); });

  it("makes the project, the app named after the repository and its variables, and the first build sees them (secret masked in its log)", async () => {
    const { owner, user } = await world();
    const full = `${user}/env-app`;
    fake.addRepository({ fullName: full, dir: resolve(fixtures, "env-app") });
    const res = await importProject(owner, {
      repository: full, projectName: "Env Shop", port: 8080, healthCheckPath: "/health",
      env: [
        { key: "PLAIN_VAR", value: PLAIN },
        { key: "SECRET_VAR", value: SECRET, secret: true },
        { key: "PREVIEW_ONLY", value: "p", target: ["preview"] },
      ],
    });
    expect(res.statusCode, res.body).toBe(201);
    const { project: made, app: theApp, deployment: dep } = res.json();
    expect(made).toMatchObject({ name: "Env Shop", slug: "env-shop" });
    expect(theApp).toMatchObject({ name: "env-app", slug: "env-app", projectId: made.id, port: 8080, healthCheckPath: "/health", source: { type: "github", repo: full, branch: "main" } });
    expect(dep).toMatchObject({ status: "queued", environmentKind: "production", commit: { repository: full } });
    // The owner is the project's admin, as when the project is made by projectsCreate.
    expect(await t.db.select().from(projectMember).where(eq(projectMember.projectId, made.id))).toMatchObject([{ userId: owner.userId, role: "admin" }]);

    // production: PLAIN_VAR and SECRET_VAR; preview: all three. The secret is encrypted at rest.
    const rows = await t.db.select().from(envVar).where(eq(envVar.appId, theApp.id));
    expect(rows.map((r) => `${r.kind}:${r.key}:${r.secret}`).sort()).toEqual([
      "preview:PLAIN_VAR:false", "preview:PREVIEW_ONLY:false", "preview:SECRET_VAR:true", "production:PLAIN_VAR:false", "production:SECRET_VAR:true",
    ]);
    expect(rows.find((r) => r.key === "SECRET_VAR")!.value).toMatch(/^v1:/);
    expect(JSON.stringify(rows.map((r) => r.value))).not.toContain(SECRET);
    const listed = (await t.call(routes.envList, { as: asPerson(owner), params: { project: made.slug, app: theApp.slug, kind: "production" } })).json().items;
    expect(listed.map((v: { key: string; value: string | null }) => [v.key, v.value])).toEqual([["PLAIN_VAR", PLAIN], ["SECRET_VAR", SECRET]]);

    // Audit: the project, the app and the variables' names, never a value.
    const events = await t.db.select().from(auditEvent);
    expect(events.map((e) => e.action).sort()).toEqual(expect.arrayContaining(["app.create", "deployment.create", "env.set", "project.create"]));
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(PLAIN);

    // The first build: fetch, then build, reading the variables as the build job does at its start.
    await runFetch(t.deps, { payload: { deploymentId: dep.id } }, never);
    images.push(imageTag(theApp.id, dep.id));
    await runBuild({ db: t.db, dataDir: t.deps.config.dataDir, encryptionKey: t.deps.key }, { payload: { deploymentId: dep.id } }, never);
    const text = (await readLogs({ dataDir: t.deps.config.dataDir, deploymentId: dep.id })).map((l) => l.text);
    expect(text).toContain(`build sees plain: ${PLAIN}`);
    expect(text).toContain("build sees secret: ***");
    expect(text.join("\n")).not.toContain(SECRET);
    expect((await t.db.select().from(deployment).where(eq(deployment.id, dep.id)))[0]!.status).toBe("starting");
  }, 180_000);

  it("inspects and imports a repository made with Git's SHA-256 object format, whose commit ids are 64 characters", async () => {
    const { owner, user } = await world();
    const full = `${user}/sha256-app`;
    const { sha } = fake.addRepository({ fullName: full, dir: resolve(fixtures, "dockerfile-app"), objectFormat: "sha256" });
    expect(sha).toMatch(/^[0-9a-f]{64}$/);
    const looked = await t.call(routes.githubInspect, { as: asPerson(owner), query: { repository: full } as never });
    expect(looked.statusCode, looked.body).toBe(200);
    expect(looked.json()).toMatchObject({ repository: full, ref: "main", hasDockerfile: true });
    const res = await importProject(owner, { repository: full });
    expect(res.statusCode, res.body).toBe(201);
    const dep = res.json().deployment;
    expect(dep.commit).toMatchObject({ repository: full, sha });
    await runFetch(t.deps, { payload: { deploymentId: dep.id } }, never); // GitHub's tarball, asked for by the 64-character id
    expect((await t.db.select().from(deployment).where(eq(deployment.id, dep.id)))[0]!.sourceUploadId).not.toBeNull();
  }, 60_000);

  it("creates and attaches the databases and buckets asked for, and generates secrets and the app's address, all before the first deploy", async () => {
    const { owner, user } = await world();
    const full = `${user}/needs`;
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const body = {
      repository: full, projectName: "Needs",
      services: [{ kind: "postgres", extensions: ["vector"] }, { kind: "redis", variable: "KV_URL" }, { kind: "bucket", variable: "MEDIA" }],
      env: [{ key: "AUTH_SECRET", generate: "secret" }, { key: "APP_URL", generate: "appUrl" }, { key: "PLAIN", value: "1" }],
    };
    const dry = (await importProject(owner, body, { dryRun: "true" })).json();
    expect(dry.wouldDo.map((a: { action: string; target: string }) => `${a.action} ${a.target}`)).toEqual(expect.arrayContaining([
      "create service needs-postgres", "attach service needs-postgres to needs/needs", "create service needs-redis", "create bucket needs-files", "attach bucket needs-files to needs/needs",
    ]));
    expect(await t.db.select().from(service)).toHaveLength(0);

    const res = await importProject(owner, body);
    expect(res.statusCode, res.body).toBe(201);
    const appId = res.json().app.id;
    expect((await t.db.select().from(service)).map((s) => [s.kind, s.slug, s.extensions]).sort()).toEqual([["postgres", "needs-postgres", ["vector"]], ["redis", "needs-redis", []]]);
    expect((await t.db.select().from(serviceAttachment)).map((a) => [a.appId, a.variable]).sort()).toEqual([[appId, "DATABASE_URL"], [appId, "KV_URL"]]);
    const [b] = await t.db.select().from(bucket);
    expect(b).toMatchObject({ name: "needs-files", status: "creating", public: false });
    // The bucket's job carries the attach it makes once running; until then the build waits for it, so its variables are in the first build.
    const queued = await t.db.select().from(job);
    expect(queued.map((j) => j.type).sort()).toEqual(["fetch_source", "github_report", "provision_bucket", "provision_service", "provision_service"]);
    expect(queued.find((j) => j.type === "provision_bucket")!.payload).toEqual({ bucketId: b!.id, attach: [{ appId, prefix: "MEDIA" }] });
    expect(await pendingBucketsFor(t.db, appId)).toBe(1);
    await t.db.update(job).set({ status: "succeeded" }).where(eq(job.type, "provision_bucket"));
    expect(await pendingBucketsFor(t.db, appId)).toBe(0);

    const rows = await t.db.select().from(envVar).where(eq(envVar.appId, appId));
    expect(rows.map((r) => `${r.kind}:${r.key}:${r.secret}`).sort()).toEqual([
      "preview:AUTH_SECRET:true", "preview:PLAIN:false", "production:APP_URL:false", "production:AUTH_SECRET:true", "production:PLAIN:false",
    ]);
    const secrets = rows.filter((r) => r.key === "AUTH_SECRET").map((r) => decrypt(r.value, t.deps.key));
    expect(secrets[0]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secrets[0]).not.toBe(secrets[1]); // a preview never holds production's
    expect(rows.find((r) => r.key === "APP_URL")!.value).toMatch(/^https?:\/\/needs-needs[-.]/);
  });

  it("refuses services from anyone but the owner, and a service variable that env sets too", async () => {
    const { owner, user } = await world();
    const full = `${user}/who-stores`;
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const proj = await seedProject(t.db, owner.organisationId);
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: proj.id, userId: admin.userId, role: "admin" });
    const refused = await importApp(admin, proj.slug, { repository: full, services: [{ kind: "redis" }] });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().detail.reason).toBe("owner_only");
    expect((await importApp(admin, proj.slug, { repository: full })).statusCode).toBe(201); // without services the admin may
    for (const extra of [
      { services: [{ kind: "postgres" }], env: [{ key: "DATABASE_URL", value: "x" }] },
      { services: [{ kind: "redis", extensions: ["vector"] }] },
      { services: [{ kind: "postgres" }, { kind: "postgres" }] },
      { env: [{ key: "A", value: "1", generate: "secret" }] },
      { env: [{ key: "A" }] },
    ]) expect((await importApp(owner, proj.slug, { repository: full, ...extra })).statusCode, JSON.stringify(extra)).toBe(400);
    expect(await t.db.select().from(service)).toHaveLength(0);
  });

  it("names the project after the repository by default, and finds the next free slug", async () => {
    const { owner, user } = await world();
    const full = `${user}/Pretty App`.replace(" ", "-");
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const one = (await importProject(owner, { repository: full })).json();
    expect(one.project).toMatchObject({ name: "Pretty-App", slug: "pretty-app" });
    expect(one.app).toMatchObject({ name: "Pretty-App", slug: "pretty-app" });
    const two = (await importProject(owner, { repository: full, name: "Storefront" })).json();
    expect(two.project.slug).toBe("pretty-app-2");
    expect(two.app.slug).toBe("storefront");
  });

  it("takes build settings, with buildSettings winning over the older rootDirectory, and sets them on the app", async () => {
    const { owner, user } = await world();
    const full = `${user}/mono`;
    fake.addRepository({ fullName: full, files: { "apps/web/package.json": "{}", "apps/api/package.json": "{}" } });
    const res = await importProject(owner, {
      repository: full, rootDirectory: "apps/web", buildSettings: { rootDirectory: "apps/api", installCommand: "npm ci", buildCommand: "npm run build", startCommand: "node dist/server.js" },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().app.buildSettings).toMatchObject({ rootDirectory: "apps/api", installCommand: "npm ci", buildCommand: "npm run build", startCommand: "node dist/server.js", builder: "auto" });
    const old = await importProject(owner, { repository: full, rootDirectory: "apps/web" });
    expect(old.json().app.buildSettings).toMatchObject({ rootDirectory: "apps/web", installCommand: null });
  });

  it("an existing project takes the same body: variables and build settings, and the app is added beside the others", async () => {
    const { owner, user } = await world();
    const full = `${user}/second`;
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const proj = await seedProject(t.db, owner.organisationId);
    const res = await importApp(owner, proj.slug, { repository: full, buildSettings: { startCommand: "node a.js" }, env: [{ key: "A", value: "1" }, { key: "B", value: "2", secret: true, target: ["production"] }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).not.toHaveProperty("project");
    expect(res.json().app).toMatchObject({ projectId: proj.id, buildSettings: { startCommand: "node a.js", rootDirectory: "." } });
    expect((await t.db.select().from(envVar).where(eq(envVar.appId, res.json().app.id))).map((r) => `${r.kind}:${r.key}`).sort()).toEqual(["preview:A", "production:A", "production:B"]);
    expect(await t.db.select().from(project)).toHaveLength(1);
  });

  it("changes nothing on a dry run and lists what it would create, variables by name and visibility only", async () => {
    const { owner, user } = await world();
    const full = `${user}/dry`;
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const res = await importProject(owner, { repository: full, projectName: "Dry Run", env: [{ key: "TOKEN", value: SECRET, secret: true }] }, { dryRun: "true" });
    expect(res.statusCode, res.body).toBe(200);
    const plan = res.json();
    expect(plan.dryRun).toBe(true);
    expect(plan.wouldDo.map((a: { action: string }) => a.action)).toEqual([
      "create project", "add project admin", "create app", "create environment", "create variable", "create variable", "fetch the commit from GitHub and build it",
    ]);
    expect(plan.wouldDo.filter((a: { action: string }) => a.action === "create variable").map((a: { target: string; detail: unknown }) => [a.target, a.detail])).toEqual([
      ["dry-run/dry production TOKEN", { visibility: "secret" }], ["dry-run/dry preview TOKEN", { visibility: "secret" }],
    ]);
    expect(res.body).not.toContain(SECRET);
    expect(await t.db.select().from(project)).toHaveLength(0);
    expect(await t.db.select().from(app)).toHaveLength(0);
    expect(await t.db.select().from(envVar)).toHaveLength(0);
    expect(await t.db.select().from(job)).toHaveLength(0);
  });

  it("leaves no project behind when the repository or branch cannot be read, and refuses a bad body", async () => {
    const { owner, user } = await world();
    const full = `${user}/fails`;
    fake.addRepository({ fullName: full, files: { a: "1" } });
    expect((await importProject(owner, { repository: "nobody/nothing" })).json().detail.reason).toBe("repository_not_visible");
    expect((await importProject(owner, { repository: full, branch: "nope" })).json().detail.reason).toBe("branch_not_found");
    for (const env of [
      [{ key: "A", value: "1" }, { key: "A", value: "2" }], // twice for the same target
      [{ key: "PORT", value: "1" }], // the platform's
      [{ key: "1BAD", value: "1" }],
      [{ key: "A", value: "x\u0000y" }],
      [{ key: "A", value: "1", target: [] }],
      [{ key: "A", value: "1", target: ["staging"] }],
    ]) {
      expect((await importProject(owner, { repository: full, env })).statusCode, JSON.stringify(env)).toBe(400);
    }
    expect((await importProject(owner, { repository: full, buildSettings: { rootDirectory: "../x" } })).statusCode).toBe(400);
    // The same key for both targets is two different variables, which is allowed.
    expect((await importProject(owner, { repository: full, env: [{ key: "A", value: "1", target: ["production"] }, { key: "A", value: "2", target: ["preview"] }] })).statusCode).toBe(201);
    expect(await t.db.select().from(project)).toHaveLength(1);
  });

  it("is for whoever may create projects: a member (even a project admin) and a token without the deploy scope are refused, a deploy token is let in", async () => {
    const { owner, user } = await world();
    const full = `${user}/who`;
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const proj = await seedProject(t.db, owner.organisationId);
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: proj.id, userId: admin.userId, role: "admin" });
    expect((await importProject(admin, { repository: full })).statusCode).toBe(403);
    const noScope = await t.tokenFor(owner, { scopes: ["logs:read"] });
    const refused = await t.call(routes.projectsImport, { as: noScope, body: { repository: full } as never });
    expect(refused.json().code).toBe("missing_scope");
    const deploy = await t.tokenFor(owner, { scopes: ["deploy"] });
    expect((await t.call(routes.projectsImport, { as: deploy, body: { repository: full } as never })).statusCode).toBe(201);
    const stranger = await t.signedInOwner();
    await seedServer(t.db, stranger.organisationId);
    expect((await importProject(stranger, { repository: full })).json().detail.reason).toBe("github_not_connected");
  });
});
