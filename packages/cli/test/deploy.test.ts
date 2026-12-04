import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { diagnose } from "../../../apps/server/src/deploy/diagnose.ts";
import { extractUpload } from "../../../apps/server/src/build/upload.ts";
import { createConfigStore } from "../src/config.ts";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer, type Result } from "../src/testing.ts";

// `camp deploy` end to end through the real SDK, against a fake server that records every request and plays a script.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}deploytesttokenxxxxxxxxxxxxx01`;
const org = newId(idPrefixes.organisation);
const stamp = "2026-01-01T00:00:00.000Z";
const at = (n: number) => new Date(Date.parse(stamp) + n * 1000).toISOString();
const URL_OF = "https://web.example.test";

const project = { id: newId(idPrefixes.project), organisationId: org, name: "My site", slug: "my-site", createdAt: stamp, apps: [] };
const appOf = (name: string, over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.app), organisationId: org, projectId: project.id, serverId: newId(idPrefixes.server), name, slug: name.toLowerCase().replaceAll(" ", "-"),
  source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp, ...over,
});
const stepsOf = (state: "pending" | "done" | "failed") => ["build", "start_container", "health_check", "switch_traffic"].map((name) => ({
  name, status: state === "done" ? "succeeded" : state === "failed" ? (name === "build" ? "failed" : "skipped") : "pending", startedAt: null, finishedAt: null,
}));
const depOf = (appId: string, id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, organisationId: org, appId, environmentId: newId(idPrefixes.environment), environmentKind: "production", ref: newId(idPrefixes.sourceUpload), image: null, status,
  url: status === "live" ? URL_OF : null, rolledBackFrom: null, steps: stepsOf(status === "live" ? "done" : status === "failed" ? "failed" : "pending"), failure: null,
  createdBy: { type: "token", tokenId: newId(idPrefixes.token), userId: newId(idPrefixes.user), label: null }, createdAt: stamp, startedAt: null, finishedAt: null, ...over,
});
const logLine = (n: number, line: string, stream = "stdout") => ({ timestamp: at(n), stream, line, step: "build" });
const plan = (summary: string) => ({ dryRun: true, summary, wouldDo: [{ action: "do it", target: "thing" }], warnings: [] });

interface Script {
  apps?: ReturnType<typeof appOf>[];
  /** What each GET /deployments/{id} answers, by how many times it was asked (the last one repeats). */
  gets?: (n: number, id: string) => Record<string, unknown>;
  /** One connection of the log stream. `n` counts connections from 0. Return false to leave the stream open until the client goes. */
  stream?: (c: { n: number; since: string | null; send: (event: string, data: unknown) => void; res: ServerResponse; req: IncomingMessage }) => void | false | Promise<void | false>;
  newest?: Record<string, unknown>[];
}

interface Seen { method: string; path: string; query: URLSearchParams; auth: string | undefined }

function sse(res: ServerResponse) {
  return (event: string, data: unknown) => {
    if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

async function world(script: Script = {}) {
  const apps = script.apps ?? [appOf("Web")];
  const uploads: Buffer[] = [];
  const seen: Seen[] = [];
  let connections = 0;
  let gets = 0;
  const created: ReturnType<typeof depOf>[] = [];
  const bodies: Record<string, unknown>[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const path = u.pathname;
    const method = req.method ?? "";
    seen.push({ method, path, query: u.searchParams, auth: req.headers.authorization });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const dry = u.searchParams.get("dryRun") === "true";
    let m: RegExpExecArray | null;

    if (method === "GET" && path === "/v1/projects") return sendJson(res, 200, { items: [project], nextCursor: null });
    if (method === "GET" && /^\/v1\/projects\/[^/]+$/.test(path)) return sendJson(res, 200, project);
    if ((m = /^\/v1\/projects\/[^/]+\/apps$/.exec(path))) {
      if (method === "GET") return sendJson(res, 200, { items: apps, nextCursor: null });
      if (method === "POST") {
        const name = (JSON.parse(body.toString()) as { name: string }).name;
        if (dry) return sendJson(res, 200, plan(`Would create app ${name}.`));
        const a = appOf(name);
        apps.push(a);
        return sendJson(res, 201, a);
      }
    }
    if ((m = /^\/v1\/projects\/[^/]+\/apps\/([^/]+)$/.exec(path)) && method === "GET") {
      const a = apps.find((x) => x.slug === m![1] || x.id === m![1]);
      return a ? sendJson(res, 200, a) : sendJson(res, 404, apiError("not_found"));
    }
    if (/^\/v1\/projects\/[^/]+\/apps\/[^/]+\/uploads$/.test(path) && method === "POST") {
      if (dry) return sendJson(res, 200, plan("Would store a source archive for Web."));
      const boundary = /boundary=(.+)$/.exec(req.headers["content-type"] ?? "")?.[1] ?? "";
      const start = body.indexOf("\r\n\r\n") + 4;
      const end = body.lastIndexOf(`\r\n--${boundary}--`);
      const file = body.subarray(start, end);
      uploads.push(file);
      return sendJson(res, 201, { id: newId(idPrefixes.sourceUpload), organisationId: org, appId: apps[0]!.id, sizeBytes: file.length, fileCount: 3, createdAt: stamp });
    }
    if (/^\/v1\/projects\/[^/]+\/apps\/[^/]+\/deployments$/.test(path)) {
      if (method === "POST") {
        const d = depOf(apps[0]!.id, newId(idPrefixes.deployment), "queued");
        created.push(d);
        bodies.push(JSON.parse(body.toString()) as Record<string, unknown>);
        return sendJson(res, 202, d);
      }
      return sendJson(res, 200, { items: script.newest ?? [], nextCursor: null });
    }
    if ((m = /^\/v1\/deployments\/([^/]+)$/.exec(path)) && method === "GET") {
      const n = gets++;
      return sendJson(res, 200, (script.gets ?? ((_n, id) => depOf(apps[0]!.id, id, "live")))(n, m[1]!));
    }
    if (/^\/v1\/deployments\/[^/]+\/logs\/stream$/.test(path)) {
      const send = sse(res);
      const n = connections++;
      const out = await script.stream?.({ n, since: u.searchParams.get("since"), send, res, req });
      if (out !== false && !res.writableEnded && !res.destroyed) res.end();
      return;
    }
    sendJson(res, 404, apiError("not_found"));
  });
  closers.push(s.close);
  const cli = (argv: string[], options: { env?: Record<string, string | undefined>; cwd?: string } = {}): Promise<Result> =>
    runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, ...options.env }, ...(options.cwd && { cwd: options.cwd }) });
  const calls = (method: string, re: RegExp) => seen.filter((r) => r.method === method && re.test(r.path));
  return { cli, seen, uploads, created, bodies, calls, apps, url: s.url, connections: () => connections };
}

/** A project folder to deploy. */
function site(files: Record<string, string> = { "package.json": '{"name":"x"}', "server.js": "console.log(1)", "public/index.html": "<p>hi</p>" }): string {
  const root = mkdtempSync(join(tmpdir(), "nd-deploy-test-"));
  folders.push(root);
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  return root;
}

const goodRun = ({ send }: { send: (e: string, d: unknown) => void }) => {
  send("log", logLine(1, "Step 1/3 : install"));
  send("log", logLine(2, "Step 2/3 : build"));
  send("log", logLine(3, "Starting the app"));
  send("end", { reason: "finished" });
};
const everything = (r: Result) => r.stdout + r.stderr;

describe("the folder link, for the commands that may leave the app out", () => {
  const web = appOf("Web");
  const api = appOf("Api");
  const ids = (w: Awaited<ReturnType<typeof world>>) => w.seen.map((s) => `${s.method} ${s.path}`);

  it("after a deploy, logs, deployments list and rollback --dry-run in that folder use the linked app, with no app argument", async () => {
    const w = await world({ stream: goodRun, apps: [web, api] });
    const dir = site();
    expect((await w.cli(["deploy", dir, "--app", "api"])).code).toBe(0);
    for (const argv of [["logs"], ["deployments", "list"], ["rollback", "--dry-run"]]) {
      w.seen.length = 0;
      const r = await w.cli(argv, { cwd: dir });
      expect(r.stderr, argv.join(" ")).toMatch(/Using app api, from the link in this folder/);
      expect(r.stderr).not.toMatch(/No app was named/);
      expect(ids(w).some((s) => s.includes(`/apps/${api.id}/`)), `${argv.join(" ")}: ${ids(w).join(", ")}`).toBe(true);
      expect(ids(w).some((s) => s.includes(web.id))).toBe(false);
      expect(w.seen.some((s) => s.method === "GET" && s.path.endsWith("/apps"))).toBe(false); // never listed the apps to guess
    }
  });

  it("an app named on the command line still wins, and a link for another server is ignored (two apps: the command asks which)", async () => {
    const w = await world({ stream: goodRun, apps: [web, api] });
    const dir = site();
    expect((await w.cli(["deploy", dir, "--app", "api"])).code).toBe(0);
    w.seen.length = 0;
    await w.cli(["deployments", "list", "web"], { cwd: dir });
    expect(ids(w).some((s) => s.includes(`/apps/web/`))).toBe(true);

    const link = JSON.parse(readFileSync(join(dir, ".camp", "link.json"), "utf8")) as Record<string, string>;
    writeFileSync(join(dir, ".camp", "link.json"), JSON.stringify({ ...link, server: "https://elsewhere.example.test" }));
    const r = await w.cli(["deployments", "list"], { cwd: dir });
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toMatch(/link is for https:\/\/elsewhere\.example\.test, not .*, so it is ignored/);
    expect(r.stderr).toMatch(/No app was named/);
  });

  it("applies only when --project or CAMP_PROJECT is absent or the link's project", async () => {
    const w = await world({ stream: goodRun, apps: [web, api] });
    const dir = site();
    expect((await w.cli(["deploy", dir, "--app", "api"])).code).toBe(0);
    const same = await w.cli(["deployments", "list"], { cwd: dir, env: { CAMP_PROJECT: "my-site" } });
    expect(same.stderr).toMatch(/from the link in this folder/);
    const other = await w.cli(["deployments", "list"], { cwd: dir, env: { CAMP_PROJECT: "someone-elses" } });
    expect(other.stderr).not.toMatch(/from the link in this folder/);
  });
});

describe("a good deploy", () => {
  it("packs, uploads, follows the build, prints the URL as the last line, and the server accepts the archive", async () => {
    const w = await world({ stream: goodRun });
    const dir = site();
    const r = await w.cli(["deploy", dir]);
    expect(r.code).toBe(0);
    // C7: the result is the URL line, alone on stdout, so `url=$(camp deploy)` works. The build log and the status line are on stderr.
    expect(r.stdout).toBe(`${URL_OF}\n`);
    const err = r.stderr.split("\n");
    expect(err.filter((l) => /^(Step \d|Starting the app)/.test(l))).toEqual(["Step 1/3 : install", "Step 2/3 : build", "Starting the app"]);
    expect(err.find((l) => l.startsWith("Deployed "))).toMatch(/^Deployed dep_\w+ to production \(app web\)\.$/);
    expect(r.stderr).toMatch(/Using app web, the only one in this project/);
    expect(r.stderr).toMatch(/does NOT cancel the deployment/);

    // The right requests, in order, all with the token.
    expect(w.seen.map((s) => `${s.method} ${s.path.replace(/[a-z]{3}_\w+/g, "<id>")}`)).toEqual([
      "GET /v1/projects", // resolveProject
      "GET /v1/projects/<id>/apps", // the only app
      "POST /v1/projects/<id>/apps/<id>/uploads",
      "POST /v1/projects/<id>/apps/<id>/deployments",
      "GET /v1/projects/<id>", // for the link file
      "GET /v1/deployments/<id>/logs/stream",
      "GET /v1/deployments/<id>",
    ]);
    expect(w.seen.every((s) => s.auth === `Bearer ${TOKEN}`)).toBe(true);

    // The archive the server received unpacks with the server's own unpacker.
    expect(w.uploads).toHaveLength(1);
    const data = mkdtempSync(join(tmpdir(), "nd-deploy-data-"));
    folders.push(data);
    const uploadId = newId(idPrefixes.sourceUpload);
    mkdirSync(join(data, "uploads"));
    writeFileSync(join(data, "uploads", `${uploadId}.tar.gz`), w.uploads[0]!);
    mkdirSync(join(data, "out"));
    const done = await extractUpload({ dataDir: data, uploadId, destDir: join(data, "out") });
    expect(done.fileCount).toBe(3);
    expect(readFileSync(join(data, "out", "public", "index.html"), "utf8")).toBe("<p>hi</p>");
    expect(existsSync(join(data, "out", ".camp"))).toBe(false);
  });

  it("deploys to production: the deployment request says so, with or without --prod", async () => {
    const w = await world({ stream: goodRun });
    for (const extra of [[], ["--prod"]]) {
      const r = await w.cli(["deploy", site(), ...extra]);
      expect(r.code).toBe(0);
    }
    expect(w.created).toHaveLength(2);
    expect(w.bodies.every((b) => !("preview" in b))).toBe(true);
  });

  it("--preview <branch> sends the branch as given, says it is a preview, and prints the preview's URL alone on stdout", async () => {
    const PREVIEW_URL = "https://web-my-site-feature-x-1a2b3c4d.example.test";
    const web = appOf("Web");
    const w = await world({ stream: goodRun, apps: [web], gets: (_n, id) => depOf(web.id, id, "live", { environmentKind: "preview", url: PREVIEW_URL }) });
    const r = await w.cli(["deploy", site(), "--preview", "feature/ünï x"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${PREVIEW_URL}\n`);
    expect(w.bodies[0]).toMatchObject({ preview: { branch: "feature/ünï x" } });
    expect(r.stderr).toContain("in the preview of branch feature/ünï x.");
    expect(r.stderr).toMatch(/Deployed dep_\w+ to a preview \(app web\)\./);
  });

  it("--preview and --prod together, or a blank branch, are refused before anything is sent", async () => {
    const w = await world({ stream: goodRun });
    for (const extra of [["--preview", "x", "--prod"], ["--preview", "  "]]) {
      const r = await w.cli(["deploy", site(), ...extra]);
      expect(r.code, extra.join(" ")).toBe(exitCodes.usage);
    }
    expect(w.seen).toEqual([]);
  });

  it("--dry-run --preview names the preview in the plan and sends nothing that changes anything", async () => {
    const w = await world({ stream: goodRun });
    const r = await w.cli(["deploy", site(), "--preview", "feature/x", "--dry-run", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    const doc = r.json() as { summary: string; wouldDo: { action: string }[] };
    expect(doc.summary).toContain("in the preview of branch feature/x");
    expect(doc.wouldDo.map((a) => a.action)).toContain("create deployment (preview of feature/x)");
    expect(w.created).toHaveLength(0);
  });

  it("writes the link once, says so once, and the next deploy from that folder needs no flags", async () => {
    const w = await world({ stream: goodRun, apps: [appOf("Web"), appOf("Api")] });
    const dir = site();
    const first = await w.cli(["deploy", dir, "--app", "api"]);
    expect(first.code).toBe(0);
    expect(first.stderr).toMatch(/Saved .camp[\\/]link\.json/);
    expect(first.stderr).toMatch(/\.gitignore/);
    const link = JSON.parse(readFileSync(join(dir, ".camp", "link.json"), "utf8")) as Record<string, string>;
    expect(link).toMatchObject({ version: 1, server: w.url, project: project.id, projectSlug: "my-site", appSlug: "api" });
    expect(JSON.stringify(link)).not.toContain(TOKEN);
    expect(Object.keys(link).sort()).toEqual(["app", "appSlug", "project", "projectSlug", "server", "version"]);

    w.seen.length = 0;
    const second = await w.cli(["deploy", dir]); // two apps, no --app: only the link can say which
    expect(second.code).toBe(0);
    expect(second.stderr).not.toMatch(/Saved/);
    expect(second.stderr).toMatch(/app api \(the link in/);
    expect(w.seen.some((s) => s.path.endsWith("/apps") && s.method === "GET")).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, ".camp", "link.json"), "utf8"))).toEqual(link); // not rewritten
  });

  it("does not upload the link folder, env files or ignored files", async () => {
    const w = await world({ stream: goodRun });
    const dir = site({ "app.js": "a", ".env": "SECRET=1", ".gitignore": "*.log\n", "x.log": "l", ".camp/link.json": "{}", "node_modules/m/i.js": "m" });
    const r = await w.cli(["deploy", dir, "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/Did not upload 1 file that may hold secrets \(\.env\).*leaked secret.*--include-secrets/);
    const data = mkdtempSync(join(tmpdir(), "nd-deploy-data-"));
    folders.push(data);
    const uploadId = newId(idPrefixes.sourceUpload);
    mkdirSync(join(data, "uploads"));
    writeFileSync(join(data, "uploads", `${uploadId}.tar.gz`), w.uploads[0]!);
    mkdirSync(join(data, "out"));
    await extractUpload({ dataDir: data, uploadId, destDir: join(data, "out") });
    expect(readdirSync(join(data, "out")).sort()).toEqual([".gitignore", "app.js"]);
  });

  it("C12: a config folder inside the app is never sent, and the dry run and the deploy say which files were left out as secrets", async () => {
    const w = await world({ stream: goodRun });
    const dir = site({ "app.js": "a", ".npmrc": "//r.test/:_authToken=abc\n", ".env": "S=1" });
    const cfg = join(dir, "my-config");
    createConfigStore(cfg).saveServer(w.url, TOKEN);
    const env = { CAMP_CONFIG_DIR: cfg };
    const dry = await w.cli(["deploy", dir, "--app", "web", "--dry-run", "--json"], { env });
    const files = dry.json<{ files: { list: string[]; secrets: { path: string }[] } }>().files;
    expect(files.list).toEqual(["app.js"]);
    expect(files.secrets.map((s) => s.path).sort()).toEqual([".env", ".npmrc"]);
    const text = await w.cli(["deploy", dir, "--app", "web", "--dry-run"], { env });
    expect(text.stdout).toMatch(/Left out as possible secrets \(2\).*--include-secrets/s);
    const real = await w.cli(["deploy", dir, "--app", "web"], { env });
    expect(real.stderr).toMatch(/Did not upload 2 files that may hold secrets \(\.env, \.npmrc\).*--include-secrets/);
    const sent = await w.cli(["deploy", dir, "--app", "web", "--include-secrets"], { env });
    expect(sent.stderr).not.toMatch(/may hold secrets/);
    expect(JSON.stringify([...w.uploads.map((u) => u.toString("latin1"))])).not.toContain("my-config");
  });

  it("--json: JSON lines with the same shapes login uses, a final deployed event and an end line, and no secret", async () => {
    const w = await world({ stream: goodRun });
    const r = await w.cli(["deploy", site(), "--json"]);
    expect(r.code).toBe(0);
    const lines = r.lines<{ event: string; data: Record<string, unknown> }>();
    expect(lines.map((l) => l.event)).toEqual(["created", "log", "log", "log", "deployed", "end"]);
    expect(lines[0]!.data).toMatchObject({ deployment: { status: "queued", url: null }, app: { slug: "web", createdByThisCommand: false }, upload: { fileCount: 3 } });
    expect(lines[1]!.data).toEqual(logLine(1, "Step 1/3 : install"));
    const deployed = lines[4]!.data as { deployment: { id: string; status: string; url: string }; url: string };
    expect(deployed.url).toBe(URL_OF);
    expect(deployed.deployment).toMatchObject({ status: "live", url: URL_OF });
    expect(lines[5]!.data).toEqual({ reason: "finished", ok: true });
    expect(everything(r)).not.toContain(TOKEN);
  });
});

describe("a deploy that does not end well", () => {
  const SERVING = newId(idPrefixes.deployment);
  const failure = (over: Record<string, unknown> = {}) => ({
    step: "health_check", kind: "wrong_port", reason: "The app did not answer on port 3000 within 60 seconds.", lastLines: ["Example app listening on port 8080", "second line"],
    nextAction: "The app listens on 8080 but is set to 3000. Run `camp apps set web --port 8080 && camp deploy --prod`.", command: "camp apps set web --port 8080 && camp deploy --prod",
    servingDeploymentId: SERVING, logsHidden: false, ...over,
  });
  const failing = (f: Record<string, unknown>, status = "failed") => ({
    stream: ({ send }: { send: (e: string, d: unknown) => void }) => {
      send("log", logLine(1, "building"));
      send("log", logLine(2, "boom", "stderr"));
      send("end", { reason: status === "cancelled" ? "cancelled" : "failed" });
    },
    gets: (_n: number, id: string) => depOf(appOf("Web").id, id, status, { failure: f }),
  });

  it("failed: exit 7, the reason, the last lines, the next action and which deployment is still serving; no URL", async () => {
    const w = await world(failing(failure()));
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(exitCodes.operationFailed);
    expect(r.stderr).toMatch(/failed at the "health_check" step: The app did not answer on port 3000/);
    expect(r.stderr).toMatch(/Example app listening on port 8080/);
    expect(r.stderr).toContain(`Production is unaffected: deployment ${SERVING} is still serving`);
    expect(r.stderr).toMatch(/next:\s+The app listens on 8080/);
    expect(r.stdout).toBe(""); // no result, so nothing for `url=$(...)` to capture; the log is on stderr
    expect(r.stderr).toMatch(/^building\nboom$/m);
  });

  it("failed with --json: the whole failure object unchanged, and the deployment id, in the failed event and in the end line", async () => {
    const f = failure();
    const w = await world(failing(f));
    const r = await w.cli(["deploy", site(), "--json"]);
    expect(r.code).toBe(exitCodes.operationFailed);
    const lines = r.lines<{ event: string; data: Record<string, any> }>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    const failed = lines.find((l) => l.event === "failed")!;
    expect(failed.data.failure).toEqual(f);
    expect(failed.data.deployment.id).toMatch(/^dep_/);
    expect(failed.data.servingDeploymentId).toBe(SERVING);
    const end = lines.at(-1)!;
    expect(end.event).toBe("end");
    expect(end.data).toMatchObject({ reason: "failed", ok: false, error: { code: "operation_failed", detail: { deploymentId: failed.data.deployment.id, status: "failed", failure: f } } });
    expect(end.data.error.hint).toMatch(/camp apps set web --port 8080/);
  });

  it("prints a real diagnosis from the server's own diagnose, command included", async () => {
    const d = diagnose({ step: "health_check", deploymentId: newId(idPrefixes.deployment), appSlug: "web", port: 3000, memoryLimitMb: 512, lastLines: ["x"], liveDeploymentId: newId(idPrefixes.deployment), container: { exited: false, exitCode: null, oomKilled: false }, check: { port: 3000, path: "/", saw: "refused" } });
    const w = await world(failing(d));
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(7);
    expect(r.stderr).toContain(d.reason);
    expect(r.stderr).toContain(d.nextAction);
  });

  it("failed with no recorded reason still says so and where to look", async () => {
    const w = await world({ ...failing(null as never), gets: (_n, id) => depOf(appOf("Web").id, id, "failed") });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(7);
    expect(r.stderr).toMatch(/recorded no reason/);
    expect(r.stderr).toContain(`${nd} deployments get`);
  });

  it("cancelled: reported as cancelled, not as an error to fix (stdout, exit 7), with what is still serving", async () => {
    const w = await world(failing(failure({ kind: "cancelled", step: "build", reason: "Cancelled by ann@example.com.", nextAction: "Nothing to fix. To try again, run `camp deploy --prod`.", command: "camp deploy --prod" }), "cancelled"));
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(7);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/was cancelled: Cancelled by ann@example\.com\. It is not an error to fix\. Production is unaffected/);
    expect(r.stderr).not.toMatch(/error:/);
    const j = await w.cli(["deploy", site(), "--json"]);
    expect(j.lines<{ event: string; data: { ok?: boolean; reason?: string } }>().map((l) => l.event)).toEqual(["created", "log", "log", "cancelled", "end"]);
    expect(j.lines<{ event: string; data: { reason?: string } }>().at(-1)!.data).toEqual({ reason: "cancelled", ok: false });
  });

  it("superseded: judged by status, not by the end reason; reports the newer deployment, never the URL as a success", async () => {
    const NEWER = newId(idPrefixes.deployment);
    const newer = depOf(appOf("Web").id, NEWER, "live");
    const w = await world({
      stream: ({ send }) => { send("log", logLine(1, "built")); send("end", { reason: "finished" }); }, // "finished" also covers superseded
      gets: (_n, id) => depOf(appOf("Web").id, id, "superseded", { url: null }),
      newest: [newer],
    });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(7);
    expect(r.stderr).toContain(`was replaced by a newer deployment (${NEWER}, live) before it went live`);
    expect(r.stderr).toContain(URL_OF); // the newer one's address, in the hint
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^built$/m);
    const j = await w.cli(["deploy", site(), "--json"]);
    const ev = j.lines<{ event: string; data: Record<string, any> }>().find((l) => l.event === "superseded")!; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(ev.data).toMatchObject({ wasLive: false, newer: { id: NEWER, status: "live", url: URL_OF } });
  });

  it("a deployment that sits queued with no log lines for a while is just waited for", async () => {
    const w = await world({ stream: async (c) => { await new Promise((r) => setTimeout(r, 400)); goodRun(c); } });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`${URL_OF}\n`);
  });

  it("a stream that drops resumes with `since`, shows each line once, and judges by the deployment afterwards", async () => {
    const w = await world({
      stream: ({ n, since, send, res }) => {
        if (n === 0) {
          send("log", logLine(1, "one"));
          send("log", logLine(2, "two"));
          send("log", logLine(2, "two")); // a genuine repeat at the same time
          setTimeout(() => res.destroy(), 30); // no end event
          return false;
        }
        expect(since).toBe(at(2));
        send("log", logLine(2, "two")); // replayed, inclusive of `since`
        send("log", logLine(2, "two"));
        send("log", logLine(3, "three"));
        send("end", { reason: "finished" });
      },
      gets: (n, id) => depOf(appOf("Web").id, id, n === 0 ? "building" : "live"),
    });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(0);
    expect(w.connections()).toBe(2);
    expect(r.stdout).toBe(`${URL_OF}\n`);
    expect(r.stderr.split("\n").filter((l) => ["one", "two", "three"].includes(l))).toEqual(["one", "two", "two", "three"]);
  });

  it("gives up after --timeout: exit 10, says it was NOT cancelled and how to look at it or cancel it", async () => {
    const w = await world({ stream: ({ send }) => { send("log", logLine(1, "still going")); return false; }, gets: (_n, id) => depOf(appOf("Web").id, id, "building") });
    const started = Date.now();
    const r = await w.cli(["deploy", site(), "--timeout", "1s"]);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(r.code).toBe(exitCodes.timedOut);
    expect(r.stderr).toMatch(/still building after 1s\. Stopped waiting\. Deployment dep_\w+ was NOT cancelled/);
    expect(r.stderr).toMatch(new RegExp(`${nd} deployments get dep_\\w+.*${nd} deployments cancel dep_\\w+`));
    expect(r.stderr).toMatch(/--timeout/);
    const j = await w.cli(["deploy", site(), "--json", "--timeout", "1s"]);
    expect(j.code).toBe(10);
    const lines = j.lines<{ event: string; data: Record<string, any> }>(); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(lines.find((l) => l.event === "timeout")!.data).toMatchObject({ why: "time", cancelled: false, deployment: { status: "building" } });
    expect(lines.at(-1)!.data).toMatchObject({ reason: "failed", ok: false, error: { code: "timed_out" } });
  }, 30_000);

  it("gives up when the connection keeps dropping, also with exit 10", async () => {
    const w = await world({ stream: ({ res }) => { res.destroy(); return false; }, gets: (_n, id) => depOf(appOf("Web").id, id, "building") });
    const r = await w.cli(["deploy", site(), "--timeout", "2m"]);
    expect(r.code).toBe(10);
    expect(r.stderr).toMatch(/kept dropping/);
    expect(w.connections()).toBeGreaterThan(2);
  }, 60_000);

  it("C14: access withdrawn mid-follow: exit 4, access_lost, no reconnect, and the deployment is named as not cancelled", async () => {
    const w = await world({ stream: ({ res }) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": connected\n\n: access revoked\n\n"); res.end(); return false; } });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(4);
    expect(r.stderr).toMatch(/access_lost/);
    expect(r.stderr).toMatch(/was created and is NOT cancelled/);
    expect(w.connections()).toBe(1);
  });

  it("a token that cannot read logs: exit 4, and the deployment that was created is named as not cancelled", async () => {
    const w = await world({ stream: ({ res }) => { res.writeHead(403, { "content-type": "application/json" }); res.end(JSON.stringify(apiError("missing_scope", { scope: "deploy" }))); return false; } });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(exitCodes.forbidden);
    expect(r.stderr).toMatch(/Deployment dep_\w+ was created and is NOT cancelled, but following it failed/);
    expect(w.created).toHaveLength(1);
  });

  it("Ctrl-C stops watching, says the deployment is NOT cancelled, exits 130", async () => {
    const w = await world({ stream: ({ send }) => { send("log", logLine(1, "going")); return false; }, gets: (_n, id) => depOf(appOf("Web").id, id, "building") });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 700);
    const r = await runCli(["deploy", site()], { env: { CAMP_SERVER: w.url, CAMP_TOKEN: TOKEN }, signal: abort.signal });
    expect(r.code).toBe(130);
    expect(r.stderr).toMatch(/Stopped watching\. Deployment dep_\w+ was NOT cancelled/);
    expect(r.stderr).toContain(`${nd} deployments cancel dep_`);
  });
});

describe("--no-wait", () => {
  it("returns as soon as the deployment is created and never opens the log", async () => {
    const w = await world({ stream: goodRun });
    const r = await w.cli(["deploy", site(), "--no-wait"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Deployment dep_\w+ created \(queued\) for app web\./);
    expect(r.stdout).toMatch(new RegExp(`${nd} deployments get dep_\\w+`));
    expect(r.stdout).toMatch(new RegExp(`${nd} deployments cancel dep_\\w+`));
    expect(w.connections()).toBe(0);
    expect(w.calls("GET", /^\/v1\/deployments\//)).toHaveLength(0);
  });

  it("--json prints one document with the deployment id and the commands", async () => {
    const w = await world();
    const r = await w.cli(["deploy", site(), "--no-wait", "--json"]);
    const doc = r.json<{ deployment: { id: string; status: string }; next: { state: string; cancel: string } }>();
    expect(doc.deployment.status).toBe("queued");
    expect(doc.next).toEqual({ state: `${nd} deployments get ${doc.deployment.id}`, cancel: `${nd} deployments cancel ${doc.deployment.id}` });
  });
});

describe("--dry-run", () => {
  it("lists what would be sent, asks the server for its part, uploads nothing and creates nothing", async () => {
    const w = await world();
    const dir = site({ "a.js": "1", "b/c.js": "22", ".env": "S=1", "node_modules/x.js": "x", ".gitignore": "*.log\n", "d.log": "l" });
    const r = await w.cli(["deploy", dir, "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    const doc = r.json<{ dryRun: boolean; summary: string; files: { count: number; totalBytes: number; list: string[]; leftOutCount: number; leftOut?: unknown }; server: { checked: boolean; plans: { summary: string }[]; note: string } }>();
    expect(doc.dryRun).toBe(true);
    expect(doc.files).toMatchObject({ count: 3, list: [".gitignore", "a.js", "b/c.js"], totalBytes: 9, leftOutCount: 3 });
    expect(doc.files.leftOut).toBeUndefined();
    expect(doc.server.checked).toBe(true);
    expect(doc.server.plans[0]!.summary).toMatch(/Would store a source archive/);
    expect(doc.server.note).toMatch(/cannot plan the deployment itself without an uploaded archive/);
    // Only reads, and the upload's own dry run. No archive was sent, no deployment created, no link written.
    expect(w.seen.filter((s) => s.method !== "GET").map((s) => `${s.method} ${s.query.get("dryRun")}`)).toEqual(["POST true"]);
    expect(w.uploads).toHaveLength(0);
    expect(w.created).toHaveLength(0);
    expect(existsSync(join(dir, ".camp"))).toBe(false);
  });

  it("--verbose adds each left-out path with its rule; text shows the first files and a count", async () => {
    const w = await world();
    const files: Record<string, string> = { ".gitignore": "*.log\n", "d.log": "l", ".env": "S=1" };
    for (let i = 0; i < 25; i++) files[`f${String(i).padStart(2, "0")}.js`] = "x";
    const dir = site(files);
    const j = await w.cli(["deploy", dir, "--dry-run", "--json", "--verbose"]);
    expect(j.json<{ files: { leftOut: { path: string; rule: string }[] } }>().files.leftOut).toEqual([
      expect.objectContaining({ path: ".env", rule: expect.stringMatching(/env file/) }),
      { path: "d.log", rule: ".gitignore: *.log", kind: "file" },
    ]);
    const t = await w.cli(["deploy", dir, "--dry-run", "--verbose"]);
    expect(t.stdout).toMatch(/Dry run: nothing was uploaded or created\./);
    expect(t.stdout).toMatch(/Files that would be sent \(26,/);
    expect(t.stdout).toMatch(/and 6 more \(--json lists them all\)/);
    expect(t.stdout).toContain("d.log  <- .gitignore: *.log");
  });

  it("with no server: still prints the client-side part, then the server error and its exit code", async () => {
    const r = await runCli(["deploy", site(), "--dry-run", "--json"]);
    expect(r.code).toBe(exitCodes.notSignedIn);
    const doc = r.json<{ files: { count: number }; server: { checked: boolean; error: { code: string } } }>();
    expect(doc.files.count).toBe(3);
    expect(doc.server.checked).toBe(false);
    expect(doc.server.error.code).toBe("no_server");
    expect(JSON.parse(r.stderr)).toMatchObject({ error: { code: "no_server" } });
  });

  it("with --create and a missing app: plans the app creation and creates nothing", async () => {
    const w = await world();
    const r = await w.cli(["deploy", site(), "--app", "blog", "--create", "--dry-run", "--json"]);
    expect(r.code).toBe(0);
    expect(r.json<{ summary: string; server: { plans: { summary: string }[] } }>().server.plans[0]!.summary).toBe("Would create app blog.");
    expect(w.apps.map((a) => a.slug)).toEqual(["web"]);
  });
});

describe("which app", () => {
  it("--app by slug or id", async () => {
    const w = await world({ stream: goodRun, apps: [appOf("Web"), appOf("Api")] });
    expect((await w.cli(["deploy", site(), "--app", "api"])).code).toBe(0);
    expect((await w.cli(["deploy", site(), "--app", w.apps[0]!.id])).code).toBe(0);
  });

  it("two apps and no way to choose is a usage error that lists them and says how to choose; nothing is uploaded", async () => {
    const w = await world({ apps: [appOf("Web"), appOf("Api")] });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toMatch(/Which app\? This project has 2: web, api\./);
    expect(r.stderr).toMatch(/--app <slug>/);
    expect(w.uploads).toHaveLength(0);
  });

  it("a project with no app says how to create one while deploying", async () => {
    const w = await world({ apps: [] });
    const r = await w.cli(["deploy", site()]);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toMatch(/deploy --app <name> --create/);
  });

  it("an app that does not exist is never created silently: exit 5 and the error says how", async () => {
    const w = await world();
    const r = await w.cli(["deploy", site(), "--app", "blog"]);
    expect(r.code).toBe(exitCodes.notFound);
    expect(r.stderr).toMatch(/There is no app "blog"/);
    expect(r.stderr).toContain(`${nd} deploy --app blog --create`);
    expect(w.calls("POST", /apps$/)).toHaveLength(0);
    expect(w.uploads).toHaveLength(0);
  });

  it("--create makes the missing app, says so, then deploys to it; with an existing app it just uses it", async () => {
    const w = await world({ stream: goodRun });
    const r = await w.cli(["deploy", site(), "--app", "blog", "--create", "--json"]);
    expect(r.code).toBe(0);
    expect(w.apps.map((a) => a.slug)).toEqual(["web", "blog"]);
    expect(r.lines<{ event: string; data: { app?: { slug: string; createdByThisCommand: boolean } } }>()[0]!.data.app).toMatchObject({ createdByThisCommand: true });
    expect(r.stderr).toMatch(/Created app blog/);
    const again = await w.cli(["deploy", site(), "--app", "web", "--create"]);
    expect(again.code).toBe(0);
    expect(w.calls("POST", /apps$/)).toHaveLength(1);
  });

  it("--create without --app is a usage error before any request", async () => {
    const w = await world();
    const r = await w.cli(["deploy", site(), "--create"]);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.stderr).toMatch(/--create needs --app/);
    expect(w.seen).toHaveLength(0);
  });

  it("a link to an app that is gone is a not-found that says to delete the link or choose", async () => {
    const w = await world();
    const dir = site({ "a.js": "1", ".camp/link.json": JSON.stringify({ version: 1, server: "PLACEHOLDER", project: project.id, projectSlug: "my-site", app: "app_gone", appSlug: "old" }) });
    writeFileSync(join(dir, ".camp", "link.json"), JSON.stringify({ version: 1, server: w.url, project: project.id, projectSlug: "my-site", app: "app_gone", appSlug: "old" }));
    const r = await w.cli(["deploy", dir]);
    expect(r.code).toBe(exitCodes.notFound);
    expect(r.stderr).toMatch(/linked to app app_gone, which no longer exists/);
    expect(r.stderr).toMatch(/Delete .*link\.json/);
  });

  it("a link made for another server is ignored, and not overwritten", async () => {
    const w = await world({ stream: goodRun, apps: [appOf("Web"), appOf("Api")] });
    const other = JSON.stringify({ version: 1, server: "https://elsewhere.example.test", project: project.id, projectSlug: "my-site", app: "x", appSlug: "x" });
    const dir = site({ "a.js": "1", ".camp/link.json": other });
    const r = await w.cli(["deploy", dir, "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/link is for https:\/\/elsewhere\.example\.test, not .*, so it is ignored/);
    expect(readFileSync(join(dir, ".camp", "link.json"), "utf8")).toBe(other);
  });

  it("a damaged link is warned about, left alone, and --app still works", async () => {
    const w = await world({ stream: goodRun });
    const dir = site({ "a.js": "1", ".camp/link.json": "{not json" });
    const r = await w.cli(["deploy", dir, "--app", "web"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/could not be read, so it is ignored/);
    expect(readFileSync(join(dir, ".camp", "link.json"), "utf8")).toBe("{not json");
  });
});

describe("arguments", () => {
  it("rejects a folder that does not exist, a bad --timeout and an empty folder with the right exit codes", async () => {
    const w = await world();
    expect((await w.cli(["deploy", join(tmpdir(), "nd-no-such-folder-xyz")])).code).toBe(exitCodes.usage);
    for (const bad of ["soon", "0", "-5", "25h", "10x"]) {
      const r = await w.cli(["deploy", site(), "--timeout", bad]);
      expect(r.code, bad).toBe(exitCodes.usage);
      expect(r.stderr).toMatch(/--timeout must be a duration/);
    }
    const empty = await w.cli(["deploy", site({ ".env": "S=1" }), "--app", "web"]);
    expect(empty.code).toBe(exitCodes.validation);
    expect(empty.stderr).toMatch(/nothing to upload/);
    expect(w.uploads).toHaveLength(0);
  });

  it("is not signed in: exit 3 before packing anything", async () => {
    const r = await runCli(["deploy", site()], { env: { CAMP_SERVER: "http://127.0.0.1:1" } });
    expect(r.code).toBe(exitCodes.notSignedIn);
  });

  it("accepts the exact commands the product prints: the diagnosis's and the one `apps create` prints", async () => {
    const d = diagnose({ step: "health_check", deploymentId: "dep_new", appSlug: "web", port: 3000, memoryLimitMb: 512, lastLines: [], liveDeploymentId: "dep_old", cancelled: true, cancelledBy: "ann" });
    expect(d.command).toBe(`${nd} deploy --prod`);
    const w = await world({ stream: goodRun });
    const dir = site();
    for (const printed of [d.command!, `${nd} deploy --prod`]) {
      const r = await w.cli([...printed.split(" ").slice(1), dir, "--dry-run", "--json"]);
      expect(r.code, printed).toBe(0);
    }
    const apps = await runCli(["apps", "create", "web", "--json"], {
      env: { CAMP_SERVER: w.url, CAMP_TOKEN: TOKEN, CAMP_PROJECT: project.slug },
    });
    expect(apps.json<{ next: string }>().next).toBe(`${nd} deploy --prod`);
  });

  it("--help says what --prod and --preview mean, why .env is left out, the exit codes and the JSON events", async () => {
    const r = await runCli(["deploy", "--help"]);
    expect(r.code).toBe(0);
    for (const text of ["--prod", "--preview <branch>", "previews rm <branch>", "leaked secret", "secrets management arrive", ".campignore", "--no-wait", "--timeout", "--create", "--dry-run", "NOT cancelled", `"event":"deployed"`, "Exit codes", "10  timed out", "no --message"]) {
      expect(r.stdout, text).toContain(text);
    }
  });
});

describe("the exit code table", () => {
  it("has a distinct code for giving up, and 7 for failures", () => {
    expect(exitCodes.timedOut).toBe(10);
    expect(new Set(Object.values(exitCodes)).size).toBe(Object.keys(exitCodes).length);
  });
});
