import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { diagnose, type DiagnoseFacts } from "../../../apps/server/src/deploy/diagnose.ts";
import { parseExpiry } from "../src/commands/tokens.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer, type Result } from "../src/testing.ts";

// projects, apps and tokens, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const SECRET = `${brand.tokenPrefix}thesecretshownonlyoncexxxx02`;
const org = newId(idPrefixes.organisation);
// What the API answers to an update that waits for a deploy.
const later = { appliesOnNextDeploy: true, note: "A change to the settings takes effect on the next deploy. The running version is not touched." };
const stamp = "2026-01-01T00:00:00.000Z";

const project = (name: string, slug: string) => ({ id: newId(idPrefixes.project), organisationId: org, name, slug, createdAt: stamp });
// What the list answers: the project and its apps.
const listed = (p: Record<string, unknown>) => ({ ...p, apps: [] });
const appOf = (projectId: string, over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.app), organisationId: org, projectId, serverId: newId(idPrefixes.server), name: "Web", slug: "web",
  source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null, buildMemoryLimitMb: null, buildTimeoutMinutes: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, downSince: null, rollbackVersionsKept: 10, deployOnPush: true, previewBranches: { enabled: true, patterns: [] }, previewsFromForks: false, skewProtectionMinutes: 60, createdAt: stamp, ...over,
});
const tokenOf = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.token), organisationId: org, userId: newId(idPrefixes.user), name: "ci", scopes: ["deploy", "logs:read", "rollback"],
  projectIds: null, createdFrom: "api", createdAt: stamp, lastUsedAt: null, expiresAt: null, revokedAt: null, ...over,
});
const plan = (summary: string) => ({ dryRun: true, summary, wouldDo: [{ action: "do it", target: "thing" }], warnings: [] });

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
type Handler = (call: Call) => [number, unknown];

/** A fake server answering `"METHOD /path"` from a table. Anything else is a 404 not_found, and every request is recorded. */
async function fake(table: Record<string, Handler>) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const h = table[`${call.method} ${call.path}`];
    const [status, body] = h ? h(call) : [404, apiError("not_found")];
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[], options: { env?: Record<string, string | undefined>; tty?: boolean; stdin?: PassThrough } = {}): Promise<Result> =>
    runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, ...options.env }, ...(options.tty !== undefined && { tty: options.tty }), ...(options.stdin && { stdin: options.stdin }) });
  return { cli, calls, url: s.url };
}

const page = (items: unknown[], nextCursor: string | null = null): [number, unknown] => [200, { items, nextCursor }];
const everything = (r: Result) => r.stdout + r.stderr;

describe("projects", () => {
  const web = project("My site", "my-site");

  it("lists as an aligned table, and as the API's page in JSON", async () => {
    const s = await fake({ "GET /v1/projects": () => page([listed(web), listed(project("Blog", "blog"))], "next-1") });
    const text = await s.cli(["projects", "list"]);
    expect(text.code).toBe(0);
    expect(text.stdout.split("\n")[0]).toMatch(/^NAME\s+SLUG\s+ID$/);
    expect(text.stdout).toMatch(/My site\s+my-site\s+prj_/);
    expect(text.stderr).toContain("--cursor next-1");
    const json = await s.cli(["projects", "list", "--json"]);
    expect(json.json<{ items: unknown[]; nextCursor: string }>()).toEqual({ items: [listed(web), expect.anything()], nextCursor: "next-1" });
  });

  it("says what to do when there are none", async () => {
    const s = await fake({ "GET /v1/projects": () => page([]) });
    expect((await s.cli(["projects", "list"])).stdout).toContain(`${nd} projects create <name>`);
    expect((await s.cli(["projects", "list", "--json"])).json()).toEqual({ items: [], nextCursor: null });
  });

  it("--all follows the pages to the end, --limit and --cursor are passed on", async () => {
    const a = listed(project("A", "a")), b = listed(project("B", "b")), c = listed(project("C", "c"));
    const s = await fake({
      "GET /v1/projects": ({ query }) => (query.get("cursor") === "p2" ? page([c]) : query.get("cursor") === "p1" ? page([b], "p2") : page([a], "p1")),
    });
    const all = await s.cli(["projects", "list", "--all", "--limit", "1", "--json"]);
    expect(all.json<{ items: Array<{ slug: string }>; nextCursor: null }>().items.map((p) => p.slug)).toEqual(["a", "b", "c"]);
    expect(s.calls.map((c) => c.query.get("cursor"))).toEqual([null, "p1", "p2"]);
    const one = await s.cli(["projects", "list", "--cursor", "p1", "--limit", "1", "--json"]);
    expect(one.json<{ nextCursor: string }>().nextCursor).toBe("p2");
    const bad = await s.cli(["projects", "list", "--limit", "500"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("next:");
  });

  it("creates, prints the slug and the next step, and sends the slug only when given", async () => {
    const s = await fake({ "POST /v1/projects": (c) => [201, { ...web, name: (c.body as { name: string }).name }] });
    const text = await s.cli(["projects", "create", "My site", "--slug", "my-site"]);
    expect(text.stdout).toContain("slug: my-site");
    expect(text.stdout).toContain(`${nd} apps create <name> --project my-site`);
    expect(s.calls[0]!.body).toEqual({ name: "My site", slug: "my-site" });
    const json = await s.cli(["projects", "create", "My site", "--json"]);
    expect(json.json<{ slug: string; next: string }>()).toMatchObject({ slug: "my-site", next: `${nd} apps create <name> --project my-site` });
    expect(s.calls[1]!.body).toEqual({ name: "My site" });
  });

  it("create --dry-run sends the dry-run flag, prints the plan and calls nothing else", async () => {
    const s = await fake({ "POST /v1/projects": () => [200, plan("Would create the project My site.")] });
    const r = await s.cli(["projects", "create", "My site", "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run: nothing was changed.");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    const json = await s.cli(["projects", "create", "My site", "--dry-run", "--json"]);
    expect(json.json<{ dryRun: boolean }>().dryRun).toBe(true);
  });

  it("gets, and renames with --name only", async () => {
    const s = await fake({ "GET /v1/projects/my-site": () => [200, web], "PATCH /v1/projects/my-site": (c) => [200, c.query.get("dryRun") ? plan("Would rename.") : { ...web, ...(c.body as object) }] });
    expect((await s.cli(["projects", "get", "my-site"])).stdout).toContain("slug:    my-site");
    expect((await s.cli(["projects", "get", "my-site", "--json"])).json()).toEqual(web);
    const up = await s.cli(["projects", "update", "my-site", "--name", "Renamed"]);
    expect(up.stdout).toContain("Renamed to Renamed");
    expect(s.calls.at(-1)!.body).toEqual({ name: "Renamed" });
    const none = await s.cli(["projects", "update", "my-site"]);
    expect(none.code).toBe(2);
    const dry = await s.cli(["projects", "update", "my-site", "--name", "X", "--dry-run"]);
    expect(dry.code).toBe(0);
  });

  it("maps not found and forbidden to their exit codes and prints the hint", async () => {
    const s = await fake({
      "GET /v1/projects/nope": () => [404, apiError("not_found")],
      "DELETE /v1/projects/locked": () => [403, apiError("missing_scope", { scope: "delete" })],
    });
    const nf = await s.cli(["projects", "get", "nope"]);
    expect(nf.code).toBe(5);
    expect(nf.stderr).toMatch(/error: .*\(not_found\)\nnext: {2}\S/);
    const fb = await s.cli(["projects", "delete", "locked", "--yes"]);
    expect(fb.code).toBe(4);
    expect(fb.stderr).toContain("next:");
    const json = await s.cli(["projects", "delete", "locked", "--yes", "--json"]);
    expect(json.json<{ error: { code: string; hint: string } }>().error).toMatchObject({ code: "missing_scope" });
  });

  describe("delete", () => {
    const deleted = { id: web.id, deleted: true };
    const table = (): Record<string, Handler> => ({
      "GET /v1/projects/my-site": () => [200, web],
      "DELETE /v1/projects/my-site": (c) => [200, c.query.get("dryRun") ? plan("Would delete My site and 2 apps.") : deleted],
    });

    it("without a terminal and without --yes refuses before calling the server", async () => {
      const s = await fake(table());
      const r = await s.cli(["projects", "delete", "my-site"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--yes");
      expect(r.stderr).toContain("--dry-run");
      expect(s.calls).toHaveLength(0);
    });

    it("with --yes deletes without asking", async () => {
      const s = await fake(table());
      const r = await s.cli(["projects", "delete", "my-site", "--yes"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Deleted project my-site");
      expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /v1/projects/my-site"]);
    });

    it("--dry-run shows the server's plan, never asks, and does not delete", async () => {
      const s = await fake(table());
      const r = await s.cli(["projects", "delete", "my-site", "--dry-run"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Would delete My site and 2 apps.");
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    });

    it("in a terminal asks for the slug, and deletes only when it matches", async () => {
      const s = await fake(table());
      const asked = (text: string) => { const stdin = new PassThrough(); stdin.end(text); return Object.assign(stdin, { isTTY: true }); };
      const bad = await s.cli(["projects", "delete", "my-site"], { tty: true, stdin: asked("wrong\n") });
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("Type its slug (my-site)");
      expect(s.calls.some((c) => c.method === "DELETE")).toBe(false);
      const good = await s.cli(["projects", "delete", "my-site"], { tty: true, stdin: asked("my-site\n") });
      expect(good.code).toBe(0);
      expect(s.calls.at(-1)).toMatchObject({ method: "DELETE" });
    });
  });
});

describe("apps and which project", () => {
  const site = project("My site", "my-site");
  const web = appOf(site.id);
  const base = (): Record<string, Handler> => ({
    "GET /v1/projects/my-site/apps": () => page([web]),
    "GET /v1/projects/my-site/apps/web": () => [200, web],
    "POST /v1/projects/my-site/apps": (c) => c.query.get("dryRun") ? [200, plan("Would create the app.")] : [201, appOf(site.id, { name: (c.body as { name: string }).name, slug: "api", port: (c.body as { port?: number }).port ?? 3000 })],
    "PATCH /v1/projects/my-site/apps/web": (c) => [200, c.query.get("dryRun") ? plan("Would change web.") : { ...web, ...(c.body as object), ...later }],
    "DELETE /v1/projects/my-site/apps/web": (c) => [200, c.query.get("dryRun") ? plan("Would stop web and remove 3 deployments.") : { id: web.id, deleted: true }],
  });

  it("takes the project from --project, then CAMP_PROJECT", async () => {
    const s = await fake(base());
    expect((await s.cli(["apps", "list", "--project", "my-site"])).code).toBe(0);
    expect((await s.cli(["apps", "list"], { env: { CAMP_PROJECT: "my-site" } })).code).toBe(0);
    expect((await s.cli(["apps", "list", "--project", "my-site"], { env: { CAMP_PROJECT: "other" } })).code).toBe(0);
    expect(s.calls.every((c) => c.path === "/v1/projects/my-site/apps")).toBe(true);
  });

  it("with no choice and exactly one project, uses it and says so on stderr", async () => {
    const s = await fake({ ...base(), "GET /v1/projects": () => page([listed(site)]), [`GET /v1/projects/${site.id}/apps`]: () => page([web]) });
    const r = await s.cli(["apps", "list", "--json"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toContain("Using project my-site, the only one you can see");
    expect(r.json<{ items: unknown[] }>().items).toHaveLength(1);
    expect(r.stdout).not.toContain("Using project");
  });

  it("with none or several projects fails with a usage error that says how to choose", async () => {
    const many = await fake({ "GET /v1/projects": () => page([listed(site), listed(project("Blog", "blog"))]) });
    const r = await many.cli(["apps", "list"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("my-site, blog");
    expect(r.stderr).toContain("--project <slug>");
    expect(r.stderr).toContain("CAMP_PROJECT");
    const none = await fake({ "GET /v1/projects": () => page([]) });
    const n = await none.cli(["apps", "get", "web"]);
    expect(n.code).toBe(2);
    expect(n.stderr).toContain(`${nd} projects create <name>`);
    const json = await many.cli(["apps", "list", "--json"]);
    expect(json.json<{ error: { code: string; detail: { projects: string[] } } }>().error).toMatchObject({ code: "usage_error", detail: { projects: ["my-site", "blog"] } });
  });

  it("lists with name, slug, id, port and since when an app is down, and follows pages with --all", async () => {
    const s = await fake({
      "GET /v1/projects/my-site/apps": ({ query }) => (query.get("cursor") ? page([appOf(site.id, { slug: "two", name: "Two", port: 8080, url: "http://two.example.test", downSince: "2026-12-14T01:49:28.000Z" })]) : page([web], "c1")),
    });
    const r = await s.cli(["apps", "list", "--project", "my-site", "--all"]);
    expect(r.stdout.split("\n")[0]).toMatch(/^NAME\s+SLUG\s+ID\s+PORT\s+URL\s+DOWN SINCE$/);
    expect(r.stdout).toMatch(/Two\s+two\s+app_\S+\s+8080\s+http:\/\/two\.example\.test\s+2026-12-14T01:49:28\.000Z$/m);
    expect(r.stdout).toMatch(/Web\s+web\s+app_\S+\s+3000\s+-\s+-$/m);
    expect(s.calls).toHaveLength(2);
  });

  it("creates with the settings given, prints its slug and the deploy command", async () => {
    const s = await fake(base());
    const r = await s.cli(["apps", "create", "API", "--project", "my-site", "--port", "8080", "--memory", "1024", "--build-command", "npm run build", "--builder", "dockerfile"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("slug: api");
    expect(r.stdout).toContain(`${nd} deploy --prod`);
    expect(s.calls[0]!.body).toEqual({ name: "API", port: 8080, memoryLimitMb: 1024, buildSettings: { builder: "dockerfile", buildCommand: "npm run build" } });
    const json = await s.cli(["apps", "create", "API", "--project", "my-site", "--json"]);
    expect(json.json<{ slug: string; next: string }>()).toMatchObject({ slug: "api", next: `${nd} deploy --prod` });
    expect(s.calls[1]!.body).toEqual({ name: "API" });
  });

  it("create --dry-run sends only the dry-run request", async () => {
    const s = await fake(base());
    const r = await s.cli(["apps", "create", "API", "--project", "my-site", "--dry-run"]);
    expect(r.stdout).toContain("Dry run: nothing was changed.");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });

  it("gets one app by slug or id, as text and as JSON", async () => {
    const s = await fake({ ...base(), [`GET /v1/projects/my-site/apps/${web.id}`]: () => [200, web] });
    const text = (await s.cli(["apps", "get", "web", "--project", "my-site"])).stdout;
    expect(text).toContain("health check: /");
    expect(text).toContain("build memory: 2048 MB (default)");
    expect(text).toContain("build limit:  30 minutes (default)");
    expect(text).toContain("url:          (not live)");
    expect(text).not.toContain("DOWN");
    expect((await s.cli(["apps", "get", web.id, "--project", "my-site", "--json"])).json()).toEqual(web);
    const down = await fake({ ...base(), [`GET /v1/projects/my-site/apps/${web.id}`]: () => [200, { ...web, url: "http://web.example.test", downSince: "2026-12-14T01:49:28.000Z" }] });
    expect((await down.cli(["apps", "get", web.id, "--project", "my-site"])).stdout).toContain("DOWN since:   2026-12-14T01:49:28.000Z");
  });

  describe("set", () => {
    it("sends only the settings given, each as its own flag, and says it takes effect on the next deploy", async () => {
      const s = await fake(base());
      const r = await s.cli([
        "apps", "set", "web", "--project", "my-site", "--port", "8080", "--health-path", "/health", "--cpu", "0.5", "--memory", "256",
        "--root-dir", "app", "--install-command", "npm ci", "--build-command", "npm run build", "--start-command", "node server.js", "--builder", "auto",
      ]);
      expect(r.code).toBe(0);
      expect(s.calls[0]!.body).toEqual({
        port: 8080, healthCheckPath: "/health", cpuLimit: 0.5, memoryLimitMb: 256,
        buildSettings: { builder: "auto", rootDirectory: "app", installCommand: "npm ci", buildCommand: "npm run build", startCommand: "node server.js" },
      });
      expect(r.stdout).toContain(`${later.note}\nNext: \`${nd} deploy --prod\`.`);
      const json = await s.cli(["apps", "set", "web", "--project", "my-site", "--port", "9000", "--json"]);
      expect(s.calls[1]!.body).toEqual({ port: 9000 });
      expect(json.json<{ appliesOnNextDeploy: boolean; changed: unknown; next: string }>()).toMatchObject({ appliesOnNextDeploy: true, changed: { port: 9000 }, next: `${nd} deploy --prod` });
    });

    it("sets the build memory and the build time limit, each its own flag; an empty value goes back to the default", async () => {
      const s = await fake(base());
      const r = await s.cli(["apps", "set", "web", "--project", "my-site", "--build-memory", "2048", "--build-timeout", "45"]);
      expect(r.code).toBe(0);
      expect(s.calls[0]!.body).toEqual({ buildSettings: { buildMemoryLimitMb: 2048, buildTimeoutMinutes: 45 } });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--build-memory", "", "--build-timeout", ""]);
      expect(s.calls[1]!.body).toEqual({ buildSettings: { buildMemoryLimitMb: null, buildTimeoutMinutes: null } });
      const created = await s.cli(["apps", "create", "API", "--project", "my-site", "--build-memory", "1536"]);
      expect(created.code).toBe(0);
      expect(s.calls[2]!.body).toEqual({ name: "API", buildSettings: { buildMemoryLimitMb: 1536 } });
    });

    it("--skew-window sets how many minutes the previous version is kept (0 is off) and refuses a value outside 0 to 1440", async () => {
      const s = await fake(base());
      expect((await s.cli(["apps", "set", "web", "--project", "my-site", "--skew-window", "90"])).code).toBe(0);
      expect(s.calls[0]!.body).toEqual({ skewProtectionMinutes: 90 });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--skew-window", "0"]);
      expect(s.calls[1]!.body).toEqual({ skewProtectionMinutes: 0 });
      for (const bad of ["1441", "-1", "x", ""]) {
        const r = await s.cli(["apps", "set", "web", "--project", "my-site", "--skew-window", bad]);
        expect(r.code, bad).not.toBe(0);
        expect(r.stderr).toContain("--skew-window must be a whole number from 0 to 1440");
      }
      expect(s.calls).toHaveLength(2);
    });

    it("--fork-previews turns previews from forks on or off, and refuses anything else", async () => {
      const s = await fake(base());
      expect((await s.cli(["apps", "set", "web", "--project", "my-site", "--fork-previews", "on"])).code).toBe(0);
      expect(s.calls[0]!.body).toEqual({ previewsFromForks: true });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--fork-previews", "off"]);
      expect(s.calls[1]!.body).toEqual({ previewsFromForks: false });
      const bad = await s.cli(["apps", "set", "web", "--project", "my-site", "--fork-previews", "yes"]);
      expect(bad.code).not.toBe(0);
      expect(bad.stderr).toContain("--fork-previews must be on or off");
      expect(s.calls).toHaveLength(2);
    });

    it("--production-branch, --previews and --preview-branches send the branch settings, and get shows the previews", async () => {
      const s = await fake(base());
      expect((await s.cli(["apps", "set", "web", "--project", "my-site", "--production-branch", "release"])).code).toBe(0);
      expect(s.calls[0]!.body).toEqual({ productionBranch: "release" });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--previews", "off"]);
      expect(s.calls[1]!.body).toEqual({ previewBranches: { enabled: false } });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--previews", "on", "--preview-branches", "*, !dependabot/*"]);
      expect(s.calls[2]!.body).toEqual({ previewBranches: { enabled: true, patterns: ["*", "!dependabot/*"] } });
      await s.cli(["apps", "set", "web", "--project", "my-site", "--preview-branches", ""]);
      expect(s.calls[3]!.body).toEqual({ previewBranches: { patterns: [] } });
      const bad = await s.cli(["apps", "set", "web", "--project", "my-site", "--previews", "yes"]);
      expect(bad.code).not.toBe(0);
      expect(bad.stderr).toContain("--previews must be on or off");
      expect(s.calls).toHaveLength(4);
      await s.cli(["apps", "set", "web", "--project", "my-site", "--deploy-on-push", "off"]);
      expect(s.calls[4]!.body).toEqual({ deployOnPush: false });
      expect((await s.cli(["apps", "set", "web", "--project", "my-site", "--deploy-on-push", "no"])).stderr).toContain("--deploy-on-push must be on or off");
      expect(s.calls).toHaveLength(5);
      const source = { type: "github", repo: "o/r", branch: "main", repositoryId: 1, installationId: 2 };
      const gh = await fake({ ...base(), "GET /v1/projects/my-site/apps/web": () => [200, { ...web, source, previewBranches: { enabled: true, patterns: ["*", "!dependabot/*"] } }] });
      expect((await gh.cli(["apps", "get", "web", "--project", "my-site"])).stdout).toContain("previews:     on, *, !dependabot/*");
      const offPush = await fake({ ...base(), "GET /v1/projects/my-site/apps/web": () => [200, { ...web, source, deployOnPush: false }] });
      expect((await offPush.cli(["apps", "get", "web", "--project", "my-site"])).stdout).toContain("deploy on push: off (deploy with `camp apps sync`)");
    });

    it("an empty command goes back to the detected one, and --name renames", async () => {
      const s = await fake(base());
      await s.cli(["apps", "set", "web", "--project", "my-site", "--build-command", "", "--name", "Renamed"]);
      expect(s.calls[0]!.body).toEqual({ name: "Renamed", buildSettings: { buildCommand: null } });
    });

    it("refuses an empty change and bad values before calling the server, with a next step", async () => {
      const s = await fake(base());
      for (const argv of [["--memory", "12"], ["--build-memory", "100"], ["--build-memory", "x"], ["--build-timeout", "0"], ["--build-timeout", "9999"], ["--port", "70000"], ["--port", "abc"], ["--health-path", "health"], ["--cpu", "0"], ["--builder", "x"], []]) {
        const r = await s.cli(["apps", "set", "web", "--project", "my-site", ...argv]);
        expect(r.code, argv.join(" ")).toBe(2);
        expect(r.stderr).toContain("next:");
      }
      expect(s.calls).toHaveLength(0);
    });

    it("--dry-run passes the flag with the same body and calls nothing else", async () => {
      const s = await fake(base());
      const r = await s.cli(["apps", "set", "web", "--project", "my-site", "--port", "8080", "--dry-run"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Would change web.");
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]).toMatchObject({ method: "PATCH", body: { port: 8080 } });
      expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    });

    it("an unknown app is not found (exit 5) with the hint", async () => {
      const s = await fake({ "PATCH /v1/projects/my-site/apps/ghost": () => [404, apiError("not_found")] });
      const r = await s.cli(["apps", "set", "ghost", "--project", "my-site", "--port", "80"]);
      expect(r.code).toBe(5);
      expect(r.stderr).toContain("next:");
    });
  });

  describe("delete", () => {
    it("needs --yes without a terminal, and calls nothing when it is missing", async () => {
      const s = await fake(base());
      const r = await s.cli(["apps", "delete", "web", "--project", "my-site"]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--yes");
      expect(s.calls).toHaveLength(0);
      const noProject = await s.cli(["apps", "delete", "web"]);
      expect(noProject.code).toBe(2);
      expect(s.calls).toHaveLength(0);
    });

    it("deletes with --yes, and previews with --dry-run", async () => {
      const s = await fake(base());
      const dry = await s.cli(["apps", "delete", "web", "--project", "my-site", "--dry-run"]);
      expect(dry.stdout).toContain("Would stop web and remove 3 deployments.");
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.query.get("dryRun")).toBe("true");
      const yes = await s.cli(["apps", "delete", "web", "--project", "my-site", "--yes", "--json"]);
      expect(yes.json()).toEqual({ id: web.id, deleted: true });
      expect(s.calls).toHaveLength(2);
    });
  });
});

describe("tokens", () => {
  const created = tokenOf({ name: "agent" });
  const refusal = apiError("forbidden", { reason: "person_only", needs: "person" }, {
    hint: `This needs a person signed in to the dashboard. Tokens cannot do it. To make a token on the server itself, run "camp-admin token create --name <name>".`,
  });

  it("create prints the secret exactly once, marked as shown once", async () => {
    const s = await fake({ "POST /v1/tokens": () => [201, { ...created, secret: SECRET }] });
    const r = await s.cli(["tokens", "create", "--name", "agent"]);
    expect(r.code).toBe(0);
    expect(everything(r).split(SECRET)).toHaveLength(2);
    expect(r.stdout).toContain("Secret (shown once");
    expect(s.calls[0]!.body).toEqual({ name: "agent" });
  });

  it("create in JSON mode puts the secret in the single document, once, and nowhere else", async () => {
    const s = await fake({ "POST /v1/tokens": () => [201, { ...created, secret: SECRET }] });
    const r = await s.cli(["tokens", "create", "--name", "agent", "--json"]);
    expect(r.json<{ secret: string; secretShownOnce: boolean }>()).toMatchObject({ secret: SECRET, secretShownOnce: true });
    expect(everything(r).split(SECRET)).toHaveLength(2);
    expect(r.stderr).not.toContain(SECRET);
  });

  it("sends scopes, projects (a slug becomes its id) and an expiry", async () => {
    const site = project("My site", "my-site");
    const other = newId(idPrefixes.project);
    const s = await fake({ "GET /v1/projects/my-site": () => [200, site], "POST /v1/tokens": () => [201, { ...created, secret: SECRET }] });
    const r = await s.cli(["tokens", "create", "--name", "agent", "--scope", "deploy", "--scope", "logs:read,rollback", "--for-project", other, "--project", "my-site", "--expires", "30d"], { env: { CAMP_PROJECT: "ignored-env" } });
    expect(r.code).toBe(0);
    const body = s.calls.at(-1)!.body as { scopes: string[]; projectIds: string[]; expiresAt: string };
    expect(body.scopes).toEqual(["deploy", "logs:read", "rollback"]);
    expect(body.projectIds).toEqual([other, site.id]);
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    expect(s.calls.filter((c) => c.path.startsWith("/v1/projects"))).toHaveLength(1); // the id was not looked up
  });

  it("rejects an unknown scope and a bad expiry before calling the server, listing what is valid", async () => {
    const s = await fake({});
    const scope = await s.cli(["tokens", "create", "--name", "x", "--scope", "root"]);
    expect(scope.code).toBe(2);
    expect(scope.stderr).toContain("deploy, logs:read, rollback, delete, domains, secrets:read");
    const when = await s.cli(["tokens", "create", "--name", "x", "--expires", "soon"]);
    expect(when.code).toBe(2);
    expect((await s.cli(["tokens", "create"])).code).toBe(2);
    expect(s.calls).toHaveLength(0);
  });

  it("parseExpiry reads durations and dates", () => {
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(parseExpiry("30d", now)).toBe("2026-01-31T00:00:00.000Z");
    expect(parseExpiry("12h", now)).toBe("2026-01-01T12:00:00.000Z");
    expect(parseExpiry("2w", now)).toBe("2026-01-15T00:00:00.000Z");
    expect(parseExpiry("2027-03-01", now)).toBe("2027-03-01T00:00:00.000Z");
  });

  it("create --dry-run sends the flag, shows the plan and holds no secret", async () => {
    const s = await fake({ "POST /v1/tokens": () => [200, plan("Would create the token agent.")] });
    const r = await s.cli(["tokens", "create", "--name", "agent", "--dry-run"]);
    expect(r.stdout).toContain("Would create the token agent.");
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });

  it("list shows no secret and revoke prints none; the secret never appears outside create", async () => {
    const live = tokenOf({ name: "ci", lastUsedAt: stamp });
    const dead = tokenOf({ name: "old", revokedAt: stamp });
    const owner = (t: typeof live, email: string) => ({ ...t, owner: { id: t.userId, email } });
    const s = await fake({
      "GET /v1/tokens": (c) => page([owner(live, "ann@example.com"), owner(dead, c.query.get("everyone") ? "bob@example.com" : "ann@example.com")]),
      [`DELETE /v1/tokens/${live.id}`]: (c) => [200, c.query.get("dryRun") ? plan("Would revoke ci.") : { ...live, revokedAt: stamp }],
    });
    const list = await s.cli(["tokens", "list"]);
    expect(list.stdout.split("\n")[0]).toMatch(/^NAME\s+ID\s+SCOPES\s+PROJECTS\s+LAST USED\s+EXPIRES\s+STATE$/);
    expect(list.stdout).toMatch(/old .* revoked/);
    expect((await s.cli(["tokens", "list", "--json"])).json<{ items: unknown[] }>().items).toHaveLength(2);
    expect(s.calls.at(-1)!.query.get("everyone")).toBeNull();
    // --everyone asks for everyone's tokens and shows whose each is; --all stays "every page"
    const everyone = await s.cli(["tokens", "list", "--everyone"]);
    expect(s.calls.at(-1)!.query.get("everyone")).toBe("true");
    expect(everyone.stdout.split("\n")[0]).toMatch(/^NAME\s+OWNER\s+ID\s+SCOPES/);
    expect(everyone.stdout).toMatch(/old\s+bob@example.com/);
    const revoke = await s.cli(["tokens", "revoke", live.id]);
    expect(revoke.stdout).toContain(`Revoked token ci (${live.id})`);
    const dry = await s.cli(["tokens", "revoke", live.id, "--dry-run"]);
    expect(dry.stdout).toContain("Would revoke ci.");
    for (const r of [list, revoke, dry]) expect(everything(r)).not.toContain(SECRET);
    const bad = await s.cli(["tokens", "revoke", "ci"]);
    expect(bad.code).toBe(2);
  });

  it("paging works on the list", async () => {
    const withOwner = (n: string) => { const t = tokenOf({ name: n }); return { ...t, owner: { id: t.userId, email: "ann@example.com" } }; };
    const s = await fake({ "GET /v1/tokens": ({ query }) => (query.get("cursor") ? page([withOwner("b")]) : page([withOwner("a")], "n")) });
    const r = await s.cli(["tokens", "list", "--all", "--json"]);
    expect(r.json<{ items: unknown[]; nextCursor: null }>().items).toHaveLength(2);
  });

  it("lets the server's refusal through unchanged: exit 4, its message and its hint", async () => {
    const s = await fake({
      "POST /v1/tokens": () => [403, refusal],
      "GET /v1/tokens": () => [403, refusal],
      [`DELETE /v1/tokens/${created.id}`]: () => [403, refusal],
    });
    for (const argv of [["tokens", "create", "--name", "agent"], ["tokens", "list"], ["tokens", "revoke", created.id]]) {
      const r = await s.cli(argv);
      expect(r.code, argv.join(" ")).toBe(4);
      expect(r.stderr).toContain(refusal.message);
      expect(r.stderr).toContain(`next:  ${refusal.hint}`);
      expect(r.stderr).toContain("camp-admin token create");
    }
    const json = await s.cli(["tokens", "list", "--json"]);
    expect(json.json<{ error: { code: string; hint: string; detail: unknown } }>().error).toMatchObject({ code: "forbidden", hint: refusal.hint, detail: { needs: "person" } });
  });

  it("tokens:manage: the help names the scope, the commands work with such a token, and a token without it gets missing_scope", async () => {
    for (const sub of ["create", "list", "revoke"]) {
      const help = await (await fake({})).cli(["tokens", sub, "--help"]);
      expect(help.stdout, sub).toContain("tokens:manage");
    }
    const live = tokenOf({ name: "ci" });
    const s = await fake({
      "POST /v1/tokens": () => [201, { ...created, secret: SECRET }],
      "GET /v1/tokens": () => page([{ ...live, owner: { id: live.userId, email: "ann@example.com" } }]),
      [`DELETE /v1/tokens/${live.id}`]: () => [200, { ...live, revokedAt: stamp }],
    });
    for (const argv of [["tokens", "create", "--name", "agent", "--scope", "deploy"], ["tokens", "list"], ["tokens", "revoke", live.id]]) {
      expect((await s.cli(argv)).code, argv.join(" ")).toBe(0);
    }
    const lacking = apiError("missing_scope", { scope: "tokens:manage" });
    const refused = await (await fake({ "GET /v1/tokens": () => [403, lacking] })).cli(["tokens", "list", "--json"]);
    expect(refused.code).toBe(4);
    expect(refused.json<{ error: { code: string; detail: unknown } }>().error).toMatchObject({ code: "missing_scope", detail: { scope: "tokens:manage" } });
  });
});

describe("the commands the failure diagnosis prints", () => {
  const base: DiagnoseFacts = { step: "health_check", deploymentId: "dep_new", appSlug: "web", port: 3000, memoryLimitMb: 512, lastLines: [], liveDeploymentId: "dep_old" };
  const running = { exited: false, exitCode: null, oomKilled: false };
  const cases: DiagnoseFacts[] = [
    { ...base, container: running, check: { port: 3000, path: "/", saw: "refused" }, lastLines: ["Example app listening on port 8080"] },
    { ...base, container: { exited: true, exitCode: 137, oomKilled: true }, lastLines: ["Killed"] },
    // A build over its memory limit, and a build stopped at its time limit.
    { ...base, step: "build", buildStep: "out of memory", buildMemoryLimitMb: 1024, lastLines: ["Killed"] },
    { ...base, step: "build", buildStep: "build: npm run build", buildMemoryLimitMb: 1024, buildTimeout: { ranSeconds: 1800, limitSeconds: 1800 }, lastLines: ["Creating an optimized production build"] },
    { ...base, container: running, check: { port: 3000, path: "/x", saw: { status: 404 } } },
    { ...base, container: running, check: { port: 3000, path: "/", saw: { status: 403 } } },
    { ...base, container: running, check: { port: 3000, path: "/", saw: "timeout" }, lastLines: ["Compiling..."] },
    // A build refused because the disk was nearly full.
    { ...base, step: "build", buildStep: "detect", diskLow: { freeBytes: 3 * 1024 ** 3, totalBytes: 154 * 1024 ** 3 } },
  ];
  // Every `camp apps ...` command in the text, up to the next `&&`, backtick or full stop that ends a sentence.
  const printed = (): string[] => {
    const found = new Set<string>();
    for (const facts of cases) {
      const d = diagnose(facts);
      for (const text of [d.nextAction, d.command ?? ""]) {
        for (const m of text.matchAll(new RegExp(`${nd} apps [^\`&]*?(?= &&|\`|\\.(?: |$)|$)`, "g"))) found.add(m[0].trim());
      }
    }
    return [...found];
  };

  it("covers every apps command diagnose.ts can print, so a new form cannot slip past this test", () => {
    const source = readFileSync(new URL("../../../apps/server/src/deploy/diagnose.ts", import.meta.url), "utf8");
    const inSource = new Set([...source.matchAll(/cmd\("apps", "set", [^,]+, "(--[a-z-]+)"/g)].map((m) => m[1]));
    expect([...inSource].sort()).toEqual(["--build-memory", "--build-timeout", "--health-path", "--memory", "--port", "--rollback-versions"]);
    const flags = new Set(printed().map((c) => /(--[a-z-]+)/.exec(c)![1]));
    expect([...flags].sort()).toEqual(["--build-memory", "--build-timeout", "--health-path", "--memory", "--port", "--rollback-versions"]);
  });

  it("accepts each printed command (a <placeholder> filled in) and sends the right body", async () => {
    const site = project("My site", "my-site");
    const s = await fake({ "GET /v1/projects": () => page([listed(site)]), [`GET /v1/projects/${site.id}/apps`]: () => page([]), [`PATCH /v1/projects/${site.id}/apps/web`]: (c) => [200, { ...appOf(site.id, c.body as Record<string, unknown>), ...later }] });
    const expected: Record<string, unknown> = { "--port": { port: 8080 }, "--memory": { memoryLimitMb: 1024 }, "--build-memory": { buildSettings: { buildMemoryLimitMb: 2048 } }, "--build-timeout": { buildSettings: { buildTimeoutMinutes: 60 } }, "--health-path": { healthCheckPath: "/" }, "--rollback-versions": { rollbackVersionsKept: 3 } };
    const commands = printed();
    expect(commands.length).toBeGreaterThanOrEqual(4);
    for (const command of commands) {
      const argv = command.replace("<path>", "/health").split(" ").slice(1); // drop `camp`
      s.calls.length = 0;
      const r = await s.cli(argv);
      expect(r.code, `${command}\n${r.stderr}`).toBe(0);
      const patch = s.calls.find((c) => c.method === "PATCH")!;
      const flag = /(--[a-z-]+)/.exec(command)![1]!;
      const want = command.includes("<path>") ? { healthCheckPath: "/health" } : expected[flag];
      if (flag === "--memory" || flag === "--port") expect(patch.body).toEqual({ [flag === "--port" ? "port" : "memoryLimitMb"]: Number(command.split(" ").at(-1)) });
      else if (flag === "--build-memory") expect(patch.body).toEqual({ buildSettings: { buildMemoryLimitMb: Number(command.split(" ").at(-1)) } });
      else if (flag === "--build-timeout") expect(patch.body).toEqual({ buildSettings: { buildTimeoutMinutes: Number(command.split(" ").at(-1)) } });
      else expect(patch.body).toEqual(want);
      expect(r.stderr).toContain("only one you can see"); // no --project given: the sole project is used
    }
  });
});
