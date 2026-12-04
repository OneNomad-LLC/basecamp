import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `apps import`, `apps sync`, `github status` and `github repos`, and the commit in `deployments`, through the real SDK against a fake server.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const NOW = new Date("2026-01-01T01:00:00.000Z");
const stamp = "2026-01-01T00:00:00.000Z";
const org = newId(idPrefixes.organisation);
const sha = "a".repeat(40);
const commit = { sha, message: "Ship the thing", author: "octocat", repository: "acme/web" };

const appRow = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.app), organisationId: org, projectId: newId(idPrefixes.project), serverId: newId(idPrefixes.server), name: "web", slug: "web",
  source: { type: "github", repo: "acme/web", branch: "main", repositoryId: 7, installationId: 9 },
  buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp, ...over,
});
const depRow = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.deployment), organisationId: org, appId: newId(idPrefixes.app), environmentId: newId(idPrefixes.environment), environmentKind: "production",
  ref: sha, commit, image: null, status: "queued", url: null, rolledBackFrom: null, envHash: null,
  steps: deploymentStepNames.map((name) => ({ name, status: "pending", startedAt: null, finishedAt: null })), failure: null,
  createdBy: { type: "user", userId: newId(idPrefixes.user), label: null }, createdAt: stamp, startedAt: null, finishedAt: null, ...over,
});
const plan = { dryRun: true, summary: "Would create the app.", wouldDo: [{ action: "create app", target: "my-site/web" }], warnings: [] };

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
async function fake(table: Record<string, [number, unknown]>) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    calls.push({ method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined });
    const reply = table[`${req.method} ${u.pathname}`] ?? [404, apiError("not_found")];
    sendJson(res, reply[0], reply[1]);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, CAMP_PROJECT: "my-site" }, now: () => NOW });
  return { cli, calls };
}

describe("apps import", () => {
  const made = appRow();
  const queued = depRow({ appId: made.id });
  const importPath = "POST /v1/projects/my-site/apps/import";

  it("sends the repository and the options, and with --no-wait prints the commit and how to check on the deployment", async () => {
    const s = await fake({ [importPath]: [201, { app: made, deployment: queued }] });
    const r = await s.cli(["apps", "import", "acme/web", "--app", "Storefront", "--branch", "release", "--root", "apps/web", "--port", "8080", "--no-wait", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({ repository: "acme/web", name: "Storefront", branch: "release", rootDirectory: "apps/web", port: 8080 });
    expect(r.json()).toMatchObject({ imported: true, commit, app: { slug: "web" }, deployment: { id: queued.id, status: "queued" }, next: { state: `${nd} deployments get ${queued.id}` } });
    const text = await s.cli(["apps", "import", "acme/web", "--no-wait"]);
    expect(text.stdout).toContain(`commit ${sha.slice(0, 7)} "Ship the thing" of acme/web`);
    expect(s.calls[1]!.body).toEqual({ repository: "acme/web" });
  });

  it("--dry-run prints the plan and creates nothing", async () => {
    const s = await fake({ [importPath]: [200, plan] });
    const r = await s.cli(["apps", "import", "acme/web", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Would create the app.");
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });

  it("refuses a root directory that leaves the repository before sending anything", async () => {
    const s = await fake({ [importPath]: [201, { app: made, deployment: queued }] });
    const r = await s.cli(["apps", "import", "acme/web", "--root", "../x"]);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toContain("--root");
    expect(s.calls).toHaveLength(0);
  });

  it("exits 5 with the server's words when the repository is not visible", async () => {
    const e = apiError("not_found", { reason: "repository_not_visible" }, { message: "This server's GitHub App cannot see a repository \"acme/secret\".", hint: `Check the name (\`${nd} github repos\` lists them).` });
    const s = await fake({ [importPath]: [404, e] });
    const r = await s.cli(["apps", "import", "acme/secret"]);
    expect(r.code).toBe(exitCodes.notFound);
    expect(r.stderr).toContain("cannot see a repository");
    expect(r.stderr).toContain(`${nd} github repos`);
  });
});

describe("apps sync", () => {
  const web = appRow({ slug: "web" });
  const path = "/v1/projects/my-site/apps/web";
  const queued = depRow({ appId: web.id });

  it("asks for the latest commit and, with --no-wait, says which one", async () => {
    const s = await fake({ [`POST ${path}/sync`]: [202, queued], [`GET ${path}`]: [200, web] });
    const r = await s.cli(["apps", "sync", "--app", "web", "--no-wait", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: `${path}/sync`, body: {} });
    expect(r.json()).toMatchObject({ commit, deployment: { id: queued.id } });
  });

  it("--force is sent, and --dry-run asks the server for the plan", async () => {
    const s = await fake({ [`POST ${path}/sync`]: [200, plan], [`GET ${path}`]: [200, web] });
    expect((await s.cli(["apps", "sync", "--app", "web", "--force", "--dry-run"])).code).toBe(0);
    expect(s.calls[0]!.body).toEqual({ force: true });
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });

  it("exits 11 when the latest commit is already live, with the server's hint", async () => {
    const e = apiError("conflict", { reason: "already_live", liveDeploymentId: queued.id }, { message: `Commit ${sha.slice(0, 7)} of acme/web (main) is already live.`, hint: `Push a new commit, or deploy it again anyway with \`${nd} apps sync --app web --force\`.` });
    const s = await fake({ [`POST ${path}/sync`]: [409, e], [`GET ${path}`]: [200, web] });
    const r = await s.cli(["apps", "sync", "--app", "web"]);
    expect(r.code).toBe(exitCodes.conflict);
    expect(r.stderr).toContain("is already live");
    expect(r.stderr).toContain("--force");
    expect((await s.cli(["apps", "sync", "--app", "web", "--json"])).json<{ error: { detail: { reason: string } } }>().error.detail.reason).toBe("already_live");
  });
});

describe("the commit in deployments", () => {
  it("is shown by `deployments get` and in the REF column of `deployments list`, and the upload ones are unchanged", async () => {
    const git = depRow({ id: newId(idPrefixes.deployment), status: "live", url: "https://web.example.test" });
    const upload = depRow({ id: newId(idPrefixes.deployment), ref: "upl_abc", commit: null, status: "superseded" });
    const s = await fake({
      [`GET /v1/deployments/${git.id}`]: [200, git],
      "GET /v1/projects/my-site/apps/web/deployments": [200, { items: [git, upload], nextCursor: null }],
    });
    const got = await s.cli(["deployments", "get", git.id]);
    expect(got.stdout).toContain(`commit:   ${sha.slice(0, 7)} Ship the thing`);
    expect(got.stdout).toContain("acme/web, by octocat");
    const list = await s.cli(["deployments", "list", "web"]);
    expect(list.stdout).toContain(`${sha.slice(0, 7)} Ship the thing`);
    expect(list.stdout).toContain("upl_abc");
    expect(JSON.parse((await s.cli(["deployments", "get", git.id, "--json"])).stdout).commit).toEqual(commit);
  });
});

describe("github status and repos", () => {
  const conn = { id: newId(idPrefixes.gitConnection), appId: "123", slug: "nomad-basecamp-x", name: "Nomad", htmlUrl: "https://github.com/apps/x", settingsUrl: "https://github.com/settings/apps/x", installUrl: "https://github.com/apps/x/installations/new", webhookUrl: "https://d.example.com/v1/github/webhook", createdAt: stamp };
  const install = { id: newId(idPrefixes.gitInstallation), installationId: 9, account: { login: "acme", type: "Organization" }, repositorySelection: "selected", createdAt: stamp };

  it("status says where the app is installed, never a secret", async () => {
    const s = await fake({ "GET /v1/github/connection": [200, { connected: true, needsHttps: false, connection: conn, installations: [install] }] });
    const r = await s.cli(["github", "status"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("GitHub is connected");
    expect(r.stdout).toContain("acme (Organization), selected repositories");
    const none = await fake({ "GET /v1/github/connection": [200, { connected: false, needsHttps: true, connection: null, installations: [] }] });
    expect((await none.cli(["github", "status"])).stdout).toContain("needs a public https address");
  });

  it("repos lists what the app can see, and says what to do when it sees nothing", async () => {
    const repo = { id: 7, fullName: "acme/web", private: true, defaultBranch: "main", htmlUrl: "https://github.com/acme/web", installationId: 9 };
    const s = await fake({ "GET /v1/github/repositories": [200, { items: [repo] }] });
    const r = await s.cli(["github", "repos"]);
    expect(r.stdout).toMatch(/REPOSITORY\s+DEFAULT BRANCH\s+VISIBILITY/);
    expect(r.stdout).toMatch(/acme\/web\s+main\s+private/);
    expect((await s.cli(["github", "repos", "--json"])).json<{ items: unknown[] }>().items).toHaveLength(1);
    const empty = await fake({ "GET /v1/github/repositories": [200, { items: [] }] });
    expect((await empty.cli(["github", "repos"])).stdout).toContain(`${nd} github status`);
    const gone = await fake({ "GET /v1/github/repositories": [404, apiError("not_found", { reason: "github_not_connected" })] });
    expect((await gone.cli(["github", "repos"])).code).toBe(exitCodes.notFound);
  });
});
