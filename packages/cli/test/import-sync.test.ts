import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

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

  it("sends the commands, and the variables of --env-file for production and preview (all secret with --secret), without printing a value", async () => {
    const file = join(makeTempDir(), ".env");
    writeFileSync(file, "# a comment\nAPI_URL=https://api.example.com\nexport TOKEN=\"s3cret value\"\n");
    const s = await fake({ [importPath]: [201, { app: made, deployment: queued }] });
    const r = await s.cli(["apps", "import", "acme/web", "--install-command", "npm ci", "--build-command", "npm run build:prod", "--start-command", "node dist/server.js", "--env-file", file, "--secret", "--no-wait"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toEqual({
      repository: "acme/web",
      buildSettings: { installCommand: "npm ci", buildCommand: "npm run build:prod", startCommand: "node dist/server.js" },
      env: [
        { key: "API_URL", value: "https://api.example.com", secret: true, target: ["production", "preview"] },
        { key: "TOKEN", value: "s3cret value", secret: true, target: ["production", "preview"] },
      ],
    });
    expect(r.stdout + r.stderr).not.toContain("s3cret value");
    const plain = await s.cli(["apps", "import", "acme/web", "--env-file", file, "--no-wait"]);
    expect((s.calls[1]!.body as { env: { secret: boolean }[] }).env.map((v) => v.secret)).toEqual([false, false]);
    expect(plain.code, plain.stderr).toBe(0);
  });

  it("refuses a bad .env file, a missing one, and --secret without one, before sending anything, and never repeats a value", async () => {
    const s = await fake({ [importPath]: [201, { app: made, deployment: queued }] });
    const dir = makeTempDir();
    const bad = join(dir, "bad.env");
    writeFileSync(bad, "GOOD=1\nthis is not a variable but it holds hunter2\n");
    const reserved = join(dir, "reserved.env");
    writeFileSync(reserved, "PORT=9\n1BAD=x\n");
    const empty = join(dir, "empty.env");
    writeFileSync(empty, "# nothing\n");
    for (const [argv, words] of [
      [["--env-file", bad], "line 2"], [["--env-file", reserved], "PORT"], [["--env-file", empty], "no variables"], [["--env-file", join(dir, "missing.env")], "Could not read"], [["--secret"], "--env-file"],
    ] as const) {
      const r = await s.cli(["apps", "import", "acme/web", ...argv]);
      expect(r.code, argv.join(" ")).toBe(exitCodes.usage);
      expect(r.stderr).toContain(words);
      expect(r.stderr).not.toContain("hunter2");
    }
    expect(s.calls).toHaveLength(0);
  });

  it("--detect reads the repository and sends its services and the variables Basecamp can fill; lists the rest; the env file wins", async () => {
    const file = join(makeTempDir(), ".env");
    writeFileSync(file, "REDIS_URL=redis://mine\nSTRIPE_SECRET_KEY=sk_live_hidden\n");
    const inspection = {
      repository: "acme/web", ref: "main", rootDirectory: ".", framework: "nextjs", frameworkName: "Next.js", rootDirectories: [], hasDockerfile: false, packageManager: "pnpm",
      installCommand: null, buildCommand: null, startCommand: null, port: null, truncated: false, notes: ["The compose file also runs a mail catcher for development."],
      services: [{ kind: "postgres", variable: "DATABASE_URL", extensions: ["vector"], because: [] }, { kind: "redis", variable: "REDIS_URL", extensions: [], because: [] }],
      variables: [
        { key: "AUTH_SECRET", source: "generate", value: null, secret: true, because: "" }, { key: "APP_URL", source: "appUrl", value: null, secret: false, because: "" },
        { key: "NEXT_TELEMETRY_DISABLED", source: "default", value: "1", secret: false, because: "" }, { key: "RESEND_API_KEY", source: "provide", value: null, secret: true, because: "" },
        { key: "STRIPE_SECRET_KEY", source: "provide", value: null, secret: true, because: "" },
      ],
    };
    const s = await fake({ "GET /v1/github/inspect": [200, inspection], [importPath]: [201, { app: made, deployment: queued }] });
    const r = await s.cli(["apps", "import", "acme/web", "--detect", "--env-file", file, "--service", "bucket=MEDIA", "--no-wait"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.query.get("repository")).toBe("acme/web");
    const body = s.calls[1]!.body as { services: unknown; env: { key: string }[] };
    // REDIS_URL is the person's own (in the file), so no Redis is made.
    expect(body.services).toEqual([{ kind: "bucket", variable: "MEDIA" }, { kind: "postgres", variable: "DATABASE_URL", extensions: ["vector"] }]);
    expect(body.env).toEqual([
      { key: "REDIS_URL", value: "redis://mine", secret: false, target: ["production", "preview"] },
      { key: "STRIPE_SECRET_KEY", value: "sk_live_hidden", secret: false, target: ["production", "preview"] },
      { key: "AUTH_SECRET", generate: "secret", secret: true, target: ["production", "preview"] },
      { key: "APP_URL", generate: "appUrl", secret: false, target: ["production"] },
      { key: "NEXT_TELEMETRY_DISABLED", value: "1", secret: false, target: ["production", "preview"] },
    ]);
    expect(r.stderr).toMatch(/Set these yourself.*RESEND_API_KEY\./);
    expect(r.stderr).toMatch(/mail catcher/);
    expect(r.stdout + r.stderr).not.toContain("sk_live_hidden");
    const bad = await s.cli(["apps", "import", "acme/web", "--service", "redis+vector"]);
    expect(bad.code).toBe(exitCodes.usage);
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
  const install = { id: newId(idPrefixes.gitInstallation), installationId: 9, account: { login: "acme", type: "Organization", avatarUrl: "https://github.com/acme.png" }, settingsUrl: "https://github.com/organizations/acme/settings/installations/9", repositorySelection: "selected", createdAt: stamp };

  it("status says where the app is installed, never a secret", async () => {
    const s = await fake({ "GET /v1/github/connection": [200, { connected: true, needsHttps: false, connection: conn, installations: [install] }] });
    const r = await s.cli(["github", "status"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("GitHub is connected");
    expect(r.stdout).toContain("acme (Organization), selected repositories");
    const none = await fake({ "GET /v1/github/connection": [200, { connected: false, needsHttps: true, connection: null, installations: [] }] });
    expect((await none.cli(["github", "status"])).stdout).toContain("needs a public https address");
  });

  it("install prints GitHub's install page with the single-use state and the public-app note, and opens no browser without a terminal", async () => {
    const answer = { installUrl: "https://github.com/apps/x/installations/new?state=abc", expiresAt: stamp, note: "Make public on GitHub." };
    const s = await fake({ "POST /v1/github/install/start": [200, answer] });
    const r = await s.cli(["github", "install"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(answer.installUrl);
    expect(r.stdout).toContain("Make public on GitHub.");
    expect((await s.cli(["github", "install", "--json"])).json<{ installUrl: string }>().installUrl).toBe(answer.installUrl);
    const gone = await fake({ "POST /v1/github/install/start": [404, apiError("not_found", { reason: "github_not_connected" })] });
    expect((await gone.cli(["github", "install"])).code).toBe(exitCodes.notFound);
  });

  it("repos lists what the app can see with the last push, and says what to do when it sees nothing", async () => {
    const repo = { id: 7, fullName: "acme/web", name: "web", owner: { login: "acme", type: "Organization", avatarUrl: "https://github.com/acme.png" }, private: true, defaultBranch: "main", htmlUrl: "https://github.com/acme/web", installationId: 9, pushedAt: "2026-01-01T00:00:00.000Z" };
    const s = await fake({ "GET /v1/github/repositories": [200, { items: [repo, { ...repo, id: 8, fullName: "acme/old", name: "old", private: false, pushedAt: null }], nextCursor: null }] });
    const r = await s.cli(["github", "repos"]);
    expect(r.stdout).toMatch(/REPOSITORY\s+DEFAULT BRANCH\s+VISIBILITY\s+LAST PUSH/);
    expect(r.stdout).toMatch(/acme\/web\s+main\s+private\s+1h ago/); // NOW is an hour after the push
    expect(r.stdout).toMatch(/acme\/old\s+main\s+public\s+never/);
    expect((await s.cli(["github", "repos", "--json"])).json<{ items: unknown[] }>().items).toHaveLength(2);
    const empty = await fake({ "GET /v1/github/repositories": [200, { items: [], nextCursor: null }] });
    expect((await empty.cli(["github", "repos"])).stdout).toContain(`${nd} github status`);
    const gone = await fake({ "GET /v1/github/repositories": [404, apiError("not_found", { reason: "github_not_connected" })] });
    expect((await gone.cli(["github", "repos"])).code).toBe(exitCodes.notFound);
  });

  it("repos --search and --account are sent (the account by its installation id), --all follows the pages, and an unknown account is a usage error", async () => {
    const item = (n: number) => ({ id: n, fullName: `acme/shop${n}`, name: `shop${n}`, owner: { login: "acme", type: "Organization", avatarUrl: "x" }, private: false, defaultBranch: "main", htmlUrl: "x", installationId: 9, pushedAt: stamp });
    const pages: Record<string, unknown> = { "": { items: [item(1)], nextCursor: "1" }, "1": { items: [item(2)], nextCursor: null } };
    // The table of replies is by method and path only: the pages come from the cursor, so this server answers by cursor.
    const calls: string[] = [];
    const paged = await startFakeServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      calls.push(`${u.pathname}?${u.searchParams.toString()}`);
      if (u.pathname === "/v1/github/connection") return sendJson(res, 200, { connected: true, needsHttps: false, connection: conn, installations: [install] });
      sendJson(res, 200, pages[u.searchParams.get("cursor") ?? ""]);
    });
    closers.push(paged.close);
    const run = (argv: string[]) => runCli(argv, { env: { CAMP_SERVER: paged.url, CAMP_TOKEN: TOKEN }, now: () => NOW });
    const all = await run(["github", "repos", "--search", "shop", "--account", "ACME", "--all", "--json"]);
    expect(all.code, all.stderr).toBe(0);
    expect(all.json<{ items: { fullName: string }[] }>().items.map((r) => r.fullName)).toEqual(["acme/shop1", "acme/shop2"]);
    const repoCalls = calls.filter((c) => c.startsWith("/v1/github/repositories"));
    expect(repoCalls).toHaveLength(2);
    expect(repoCalls[0]).toContain("q=shop");
    expect(repoCalls[0]).toContain("installation=9");
    expect(repoCalls[0]).toContain("limit=100");
    expect(repoCalls[1]).toContain("cursor=1");
    const unknown = await run(["github", "repos", "--account", "nobody"]);
    expect(unknown.code).toBe(exitCodes.usage);
    expect(unknown.stderr).toContain("nobody");
  });
});
