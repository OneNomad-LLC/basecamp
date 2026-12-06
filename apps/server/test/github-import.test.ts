import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { routes } from "@onenomad/schema/routes/registry";
import { deploymentSchema } from "@onenomad/schema/entities/deployment";
import { extractUpload } from "../src/build/upload.ts";
import { app, auditEvent, deployment, environment, job, sourceUpload } from "../src/db/schema.ts";
import { runFetch } from "../src/github/fetch.job.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import { seedProject, seedServer } from "./db.ts";
import { withTestApp, type Credentials, type SignedIn } from "./app.ts";
import { startFakeGitHub } from "./fake-github.ts";

// Import a repository as an app, and sync it (task 2.8), against the fake GitHub. The fetch job is run by hand here
// (nothing else claims it), so each step is seen; the whole path through the real build is github-deploy.e2e.test.ts.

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
const get = (url: string, u: SignedIn) => t.app.inject({ method: "GET", url, headers: asPerson(u).headers });

/** The manifest flow end to end: the owner has a connected GitHub app installed on `fake-user`, with every repository. */
async function connect(owner: SignedIn) {
  const s = (await t.call(routes.githubManifestStart, { as: asPerson(owner), body: {} })).json();
  const callback = await hop(s.postUrl, { [s.formField]: JSON.stringify(s.manifest) });
  const installPage = (await get(pathOf(callback), owner)).headers.location as string;
  await get(pathOf(await hop(installPage)), owner);
}

let n = 0;
const repoName = (what = "shop") => `fake-user/${what}${++n}-${randomBytes(2).toString("hex")}`;
const DOCKERFILE = "FROM busybox\nCMD [\"true\"]\n";

async function world() {
  const owner = await t.signedInOwner();
  await seedServer(t.db, owner.organisationId);
  const project = await seedProject(t.db, owner.organisationId);
  await connect(owner);
  return { owner, project };
}

const importApp = (as: SignedIn, project: string, body: Record<string, unknown>, query: Record<string, string> = {}) =>
  t.call(routes.appsImport, { as: asPerson(as), params: { project }, body: body as never, query: query as never });
const sync = (as: Credentials, project: string, appSlug: string, body: Record<string, unknown> = {}, query: Record<string, string> = {}) =>
  t.call(routes.appsSync, { as, params: { project, app: appSlug }, body: body as never, query: query as never });
const never = new AbortController().signal;
const fetchSource = (deploymentId: string) => runFetch(t.deps, { payload: { deploymentId } }, never);
const row = async (id: string) => (await t.db.select().from(deployment).where(eq(deployment.id, id)))[0]!;
const jobsOf = async (type: string) => t.db.select().from(job).where(eq(job.type, type));

describe("import", () => {
  it("creates the app on the repository's default branch, queues a deployment that names the commit, and the fetch stores the files at the top", async () => {
    const { owner, project } = await world();
    const full = repoName();
    const { sha } = fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE, "web/index.html": "hi", "README.md": "# hi" }, message: "Ship it\n\nA longer body that is not kept." });

    const res = await importApp(owner, project.slug, { repository: full });
    expect(res.statusCode, res.body).toBe(201);
    const { app: made, deployment: dep } = res.json();
    const name = full.split("/")[1]!;
    expect(made).toMatchObject({ name, slug: name, source: { type: "github", repo: full, branch: "main", repositoryId: expect.any(Number), installationId: expect.any(Number) }, buildSettings: { rootDirectory: "." } });
    expect(dep).toMatchObject({ status: "queued", ref: sha, environmentKind: "production", commit: { sha, message: "Ship it", author: "fake-user", repository: full } });
    expect(deploymentSchema.safeParse(dep).error?.issues).toBeUndefined();

    const [env] = await t.db.select().from(environment).where(eq(environment.appId, made.id));
    expect(env).toMatchObject({ kind: "production", branch: "main" });
    expect(await jobsOf("fetch_source")).toHaveLength(1);
    expect(await jobsOf("build")).toHaveLength(0);

    await fetchSource(dep.id);
    const after = await row(dep.id);
    expect(after.status).toBe("queued");
    expect(after.sourceUploadId).toMatch(/^upl_/);
    expect(await jobsOf("build")).toHaveLength(1); // now it is an upload deployment: the build job takes it from here
    expect(after).toMatchObject({ commitSha: sha, commitMessage: "Ship it", commitAuthor: "fake-user", repository: full });

    // The upload is what the build unpacks: GitHub's top folder is gone.
    const dest = mkdtempSync(join(tmpdir(), "nd-git-"));
    try {
      await extractUpload({ dataDir: t.deps.config.dataDir, uploadId: after.sourceUploadId!, destDir: dest });
      expect(readdirSync(dest).sort()).toEqual(["Dockerfile", "README.md", "web"]);
      expect(readFileSync(join(dest, "web", "index.html"), "utf8")).toBe("hi");
    } finally { rmSync(dest, { recursive: true, force: true }); }

    const events = (await t.db.select().from(auditEvent)).map((e) => e.action);
    expect(events).toEqual(expect.arrayContaining(["app.create", "deployment.create"]));

    const read = (await t.call(routes.deploymentsGet, { as: asPerson(owner), params: { deployment: dep.id } })).json();
    expect(read.commit).toMatchObject({ sha, message: "Ship it" });
  });

  it("takes a name, a branch and a root directory; finds the repository by id or in any case; names the app from the repository by default", async () => {
    const { owner, project } = await world();
    const full = repoName("Mono");
    fake.addRepository({ fullName: full, files: { "apps/admin/Dockerfile": DOCKERFILE } });
    const release = fake.push(full, "release", { create: true, files: { "apps/admin/marker": "r" }, message: "On release" });
    const [{ id }] = (await t.call(routes.githubRepositories, { as: asPerson(owner) })).json().items.filter((r: { fullName: string }) => r.fullName === full);

    const res = await importApp(owner, project.slug, { repository: String(id), name: "Admin", branch: "release", rootDirectory: "apps/admin", port: 8080 });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().app).toMatchObject({ name: "Admin", slug: "admin", port: 8080, source: { repo: full, branch: "release", repositoryId: id }, buildSettings: { rootDirectory: "apps/admin" } });
    expect(res.json().deployment.commit).toMatchObject({ sha: release.sha, message: "On release" });
    const [env] = await t.db.select().from(environment).where(eq(environment.appId, res.json().app.id));
    expect(env!.branch).toBe("release");

    const again = await importApp(owner, project.slug, { repository: full.toUpperCase().replace("FAKE-USER", "fake-USER") });
    expect(again.statusCode, again.body).toBe(201);
    expect(again.json().app.slug).toBe(full.split("/")[1]!.toLowerCase());
    const twice = await importApp(owner, project.slug, { repository: full, name: "Admin" });
    expect(twice.json().app.slug).toBe("admin-2");
  });

  it("puts production on main when the repository has one, even if its default branch is another; else on the default branch; --branch wins", async () => {
    const { owner, project } = await world();
    const both = repoName();
    fake.addRepository({ fullName: both, files: { a: "1" }, defaultBranch: "trunk" });
    fake.push(both, "main", { create: true, files: { b: "2" }, message: "On main" });
    const onMain = await importApp(owner, project.slug, { repository: both });
    expect(onMain.statusCode, onMain.body).toBe(201);
    expect(onMain.json().app.source.branch).toBe("main");
    expect(onMain.json().deployment.commit.message).toBe("On main");

    const noMain = repoName();
    fake.addRepository({ fullName: noMain, files: { a: "1" }, defaultBranch: "trunk" });
    expect((await importApp(owner, project.slug, { repository: noMain })).json().app.source.branch).toBe("trunk");
    expect((await importApp(owner, project.slug, { repository: both, branch: "trunk" })).json().app.source.branch).toBe("trunk");
  });

  it("refuses a root directory that leaves the repository", async () => {
    const { owner, project } = await world();
    const full = repoName();
    fake.addRepository({ fullName: full, files: { a: "1" } });
    for (const rootDirectory of ["../x", "/etc", "a\\b", ""]) {
      const res = await importApp(owner, project.slug, { repository: full, rootDirectory });
      expect(res.statusCode, rootDirectory).toBe(400);
    }
    expect(await t.db.select().from(app)).toHaveLength(0);
  });

  it("changes nothing on a dry run, and says what it would do", async () => {
    const { owner, project } = await world();
    const full = repoName();
    const { sha } = fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const res = await importApp(owner, project.slug, { repository: full }, { dryRun: "true" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ dryRun: true, summary: expect.stringContaining(sha.slice(0, 7)) });
    expect(await t.db.select().from(app)).toHaveLength(0);
    expect(await t.db.select().from(job)).toHaveLength(0);
  });

  it("is not_found for a repository the app cannot see, a branch that does not exist, and when GitHub is not connected, and creates nothing", async () => {
    const { owner, project } = await world();
    const full = repoName();
    fake.addRepository({ fullName: full, files: { a: "1" } });
    fake.addRepository({ fullName: `other-person/${repoName("hidden").split("/")[1]}`, files: { a: "1" } }); // another account: no installation

    const unseen = await importApp(owner, project.slug, { repository: "other-person/secret" });
    expect(unseen.statusCode).toBe(404);
    expect(unseen.json().detail.reason).toBe("repository_not_visible");
    expect(unseen.json().hint).toContain("github repos");
    expect((await importApp(owner, project.slug, { repository: "99999999" })).json().detail.reason).toBe("repository_not_visible");

    const noBranch = await importApp(owner, project.slug, { repository: full, branch: "nope" });
    expect(noBranch.statusCode).toBe(404);
    expect(noBranch.json().detail.reason).toBe("branch_not_found");
    expect(await t.db.select().from(app)).toHaveLength(0);

    const other = await t.signedInOwner();
    await seedServer(t.db, other.organisationId);
    const p2 = await seedProject(t.db, other.organisationId);
    const none = await importApp(other, p2.slug, { repository: full });
    expect(none.statusCode).toBe(404);
    expect(none.json().detail.reason).toBe("github_not_connected");
  });

  it("is for a project admin or the owner: a developer, a viewer, a token without the deploy scope and another organisation are refused", async () => {
    const { owner, project } = await world();
    const full = repoName();
    fake.addRepository({ fullName: full, files: { a: "1" } });
    const member = async (role: "admin" | "developer" | "viewer") => {
      const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
      await seedProjectMember(u.userId, role);
      return u;
    };
    const seedProjectMember = async (userId: string, role: "admin" | "developer" | "viewer") => {
      const { projectMember } = await import("../src/db/schema.ts");
      await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: project.id, userId, role });
    };
    for (const role of ["developer", "viewer"] as const) {
      const res = await importApp(await member(role), project.slug, { repository: full });
      expect(res.statusCode, role).toBe(403);
    }
    const admin = await member("admin");
    expect((await importApp(admin, project.slug, { repository: full })).statusCode).toBe(201);
    const noScope = await t.tokenFor(owner, { scopes: ["logs:read"] });
    const refused = await t.call(routes.appsImport, { as: noScope, params: { project: project.slug }, body: { repository: full } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe("missing_scope");
    const stranger = await t.signedInOwner();
    expect((await importApp(stranger, project.slug, { repository: full })).statusCode).toBe(404);
  });
});

describe("sync", () => {
  async function imported() {
    const w = await world();
    const full = repoName();
    const first = fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const res = (await importApp(w.owner, w.project.slug, { repository: full })).json();
    await fetchSource(res.deployment.id);
    return { ...w, full, first, slug: res.app.slug as string, firstDeployment: res.deployment.id as string, appId: res.app.id as string };
  }
  const goLive = (id: string) => t.db.update(deployment).set({ status: "live" }).where(eq(deployment.id, id));

  it("deploys the production branch's latest commit as a new deployment that records it", async () => {
    const x = await imported();
    await t.db.update(deployment).set({ status: "superseded" }).where(eq(deployment.id, x.firstDeployment)); // the first one is not live: nothing to refuse
    const pushed = fake.push(x.full, "main", { files: { "new.txt": "n" }, message: "Second\nmore" });
    const res = await sync(asPerson(x.owner), x.project.slug, x.slug);
    expect(res.statusCode, res.body).toBe(202);
    expect(res.json()).toMatchObject({ status: "queued", ref: pushed.sha, commit: { sha: pushed.sha, message: "Second", repository: x.full } });
    expect(res.json().id).not.toBe(x.firstDeployment);
    await fetchSource(res.json().id);
    expect((await row(res.json().id)).sourceUploadId).toMatch(/^upl_/);
    expect(await t.db.select().from(sourceUpload)).toHaveLength(2);
  });

  it("answers 409 already_live when the latest commit is what serves, unless forced; a dry run says the same", async () => {
    const x = await imported();
    await goLive(x.firstDeployment);
    const refused = await sync(asPerson(x.owner), x.project.slug, x.slug);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().detail).toMatchObject({ reason: "already_live", liveDeploymentId: x.firstDeployment });
    expect(refused.json().message).toContain(x.first.sha.slice(0, 7));
    expect(refused.json().hint).toContain("--force");
    expect((await sync(asPerson(x.owner), x.project.slug, x.slug, {}, { dryRun: "true" })).statusCode).toBe(409);
    expect(await t.db.select().from(deployment)).toHaveLength(1);

    const planned = await sync(asPerson(x.owner), x.project.slug, x.slug, { force: true }, { dryRun: "true" });
    expect(planned.statusCode, planned.body).toBe(200);
    expect(planned.json().warnings.join(" ")).toContain("already live");
    const forced = await sync(asPerson(x.owner), x.project.slug, x.slug, { force: true });
    expect(forced.statusCode, forced.body).toBe(202);
    expect(forced.json().commit.sha).toBe(x.first.sha);

    // A new commit is not "already live".
    fake.push(x.full, "main", { files: { b: "2" }, message: "Third" });
    expect((await sync(asPerson(x.owner), x.project.slug, x.slug)).statusCode).toBe(202);
  });

  it("is a 409 for an app of uploaded folders, and not_found for an unknown app", async () => {
    const x = await imported();
    const [plain] = await t.db.insert(app).values({
      id: "app_00000000000000000000000000", organisationId: x.owner.organisationId, projectId: x.project.id, serverId: (await t.db.select().from(app))[0]!.serverId,
      name: "Plain", slug: "plain", source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
    }).returning();
    await t.db.insert(environment).values({ id: "env_00000000000000000000000000", organisationId: x.owner.organisationId, appId: plain!.id, kind: "production" });
    const res = await sync(asPerson(x.owner), x.project.slug, "plain");
    expect(res.statusCode).toBe(409);
    expect(res.json().detail.reason).toBe("not_github_source");
    expect((await sync(asPerson(x.owner), x.project.slug, "nope")).statusCode).toBe(404);
  });

  it("is for a developer and up; a viewer is refused", async () => {
    const x = await imported();
    const { projectMember } = await import("../src/db/schema.ts");
    const as = async (role: "developer" | "viewer") => {
      const u = await t.signedIn({ organisationId: x.owner.organisationId, isOwner: false });
      await t.db.insert(projectMember).values({ organisationId: x.owner.organisationId, projectId: x.project.id, userId: u.userId, role });
      return asPerson(u);
    };
    expect((await sync(await as("viewer"), x.project.slug, x.slug)).statusCode).toBe(403);
    expect((await sync(await as("developer"), x.project.slug, x.slug)).statusCode).toBe(202);
  });

  it("says so in words when the repository has gone, and when GitHub lost the branch", async () => {
    const x = await imported();
    const { installationId, repositoryId } = (await t.db.select().from(app).where(eq(app.id, x.appId)))[0]!.source as { installationId: number; repositoryId: number };
    await t.db.update(app).set({ source: { type: "github", repo: "fake-user/vanished", branch: "main", repositoryId, installationId } }).where(eq(app.id, x.appId));
    const gone = await sync(asPerson(x.owner), x.project.slug, x.slug);
    expect(gone.statusCode).toBe(404);
    expect(gone.json().detail.reason).toBe("repository_gone");
    await t.db.update(app).set({ source: { type: "github", repo: x.full, branch: "deleted-branch", repositoryId, installationId } }).where(eq(app.id, x.appId));
    const [env] = await t.db.select().from(environment).where(eq(environment.appId, x.appId));
    await t.db.update(environment).set({ branch: null }).where(eq(environment.id, env!.id));
    expect((await sync(asPerson(x.owner), x.project.slug, x.slug)).json().detail.reason).toBe("branch_not_found");
  });
});

describe("the fetch, when it goes wrong", () => {
  async function queued() {
    const w = await world();
    const full = repoName();
    fake.addRepository({ fullName: full, files: { Dockerfile: DOCKERFILE } });
    const res = (await importApp(w.owner, w.project.slug, { repository: full })).json();
    return { ...w, full, id: res.deployment.id as string, appId: res.app.id as string };
  }
  const failureOf = async (x: { owner: SignedIn; id: string }) =>
    (await t.call(routes.deploymentsGet, { as: asPerson(x.owner), params: { deployment: x.id as never } })).json();

  it("ends the deployment failed with a diagnosis when the repository is gone, not queued for ever", async () => {
    const x = await queued();
    const { installationId, repositoryId } = (await t.db.select().from(app).where(eq(app.id, x.appId)))[0]!.source as { installationId: number; repositoryId: number };
    await t.db.update(app).set({ source: { type: "github", repo: "fake-user/vanished", branch: "main", repositoryId, installationId } }).where(eq(app.id, x.appId));
    await fetchSource(x.id);
    const d = await failureOf(x);
    expect(d.status).toBe("failed");
    expect(d.steps.map((s: { status: string }) => s.status)).toEqual(["failed", "skipped", "skipped", "skipped"]);
    expect(d.failure).toMatchObject({ step: "build", kind: "source_unavailable" });
    expect(d.failure.reason).toContain("fake-user/vanished");
    expect(d.failure.nextAction).toContain("apps import");
    expect(await jobsOf("build")).toHaveLength(0);
    const log = (await t.call(routes.deploymentsLogs, { as: asPerson(x.owner), params: { deployment: x.id as never }, query: {} })).json().lines.map((l: { line: string }) => l.line).join("\n");
    expect(log).toContain("Fetching");
  });

  it("ends it failed with source_too_large when the archive is over the upload limit, and keeps nothing", async () => {
    const x = await queued();
    const dir = join(t.deps.config.dataDir, "uploads");
    const listing = () => (existsSync(dir) ? readdirSync(dir).sort() : []);
    const kept = listing();
    const before = t.deps.config.maxUploadBytes;
    t.deps.config.maxUploadBytes = 100;
    try { await fetchSource(x.id); } finally { t.deps.config.maxUploadBytes = before; }
    const d = await failureOf(x);
    expect(d.failure).toMatchObject({ kind: "source_too_large", step: "build" });
    expect(d.failure.nextAction).toContain("CAMP_MAX_UPLOAD_BYTES");
    expect(await t.db.select().from(sourceUpload)).toHaveLength(0);
    expect(listing()).toEqual(kept); // no archive, partial file or scratch folder left behind
  });

  it("ends it failed with source_unavailable and the sync command when GitHub cannot be reached", async () => {
    const x = await queued();
    const before = t.deps.config.githubApiUrl;
    t.deps.config.githubApiUrl = "http://127.0.0.1:1";
    try { await fetchSource(x.id); } finally { t.deps.config.githubApiUrl = before; }
    const d = await failureOf(x);
    expect(d.failure).toMatchObject({ kind: "source_unavailable", command: expect.stringContaining("apps sync") });
    expect(d.failure.reason).toContain("could not be reached");
  });

  it("replaces a token GitHub revoked early, once, and carries on", async () => {
    const x = await queued();
    fake.expireInstallationTokens();
    await fetchSource(x.id);
    const d = await row(x.id);
    expect(d.sourceUploadId).toMatch(/^upl_/);
    expect(d.status).toBe("queued");
  });

  it("does nothing for a deployment that was cancelled meanwhile", async () => {
    const x = await queued();
    const cancelled = await t.call(routes.deploymentsCancel, { as: asPerson(x.owner), params: { deployment: x.id as never } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    await fetchSource(x.id);
    expect((await row(x.id)).status).toBe("cancelled");
    expect((await row(x.id)).sourceUploadId).toBeNull();
    expect(await jobsOf("build")).toHaveLength(0);
  });
});

