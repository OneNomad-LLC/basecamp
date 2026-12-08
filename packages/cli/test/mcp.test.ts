import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client as McpClient } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { brand } from "@onenomad/schema/brand";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cleanTempDirs, sendJson, startFakeServer } from "../src/testing.ts";

// `camp mcp` as an agent client runs it: the real CLI as a child process over stdio, an MCP SDK client on the other end,
// and a fake server standing in for the API.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
const folders: string[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

const camp = fileURLToPath(new URL("../bin/camp.js", import.meta.url));
const TOKEN = `${brand.tokenPrefix}mcptesttokenxxxxxxxxxxxxxxx01`;
const stamp = "2026-01-01T00:00:00.000Z";
const org = newId(idPrefixes.organisation);
const user = newId(idPrefixes.user);
const project = newId(idPrefixes.project);
const app = {
  id: newId(idPrefixes.app), organisationId: org, projectId: project, serverId: newId(idPrefixes.server), name: "Web", slug: "web",
  source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp,
};
const deployment = (id: string) => ({
  id, organisationId: org, appId: app.id, environmentId: newId(idPrefixes.environment), environmentKind: "production", ref: "upl", image: null, status: "queued", url: null, rolledBackFrom: null,
  steps: [], failure: null, createdBy: { type: "token", tokenId: newId(idPrefixes.token), userId: user, label: null }, createdAt: stamp, startedAt: null, finishedAt: null,
});

interface Seen { method: string; path: string; dryRun: boolean; bytes: number; body: Record<string, unknown> | null }

async function fakeApi() {
  const seen: Seen[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const method = req.method ?? "";
    const dryRun = u.searchParams.get("dryRun") === "true";
    const json = req.headers["content-type"]?.includes("json") ? (JSON.parse(body.toString()) as Record<string, unknown>) : null;
    seen.push({ method, path: u.pathname, dryRun, bytes: body.length, body: json });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return sendJson(res, 401, apiError("token_invalid"));
    if (method === "GET" && u.pathname === "/v1/auth/me") {
      return sendJson(res, 200, { user: { id: user, organisationId: org, email: "dev@example.test", isOwner: true, twoFactorEnabled: false, createdAt: stamp }, organisation: { id: org, name: "Acme" }, token: { id: newId(idPrefixes.token), scopes: ["deploy"] } });
    }
    if (method === "GET" && u.pathname === "/v1/projects/site/apps/web") return sendJson(res, 200, app);
    if (method === "POST" && u.pathname.endsWith("/uploads")) {
      if (dryRun) return sendJson(res, 200, { dryRun: true, summary: "Would store a source archive for web.", wouldDo: [{ action: "store the archive", target: "web" }], warnings: [] });
      return sendJson(res, 201, { id: newId(idPrefixes.sourceUpload), organisationId: org, appId: app.id, sizeBytes: body.length, fileCount: 2, createdAt: stamp });
    }
    if (method === "POST" && u.pathname.endsWith("/deployments")) return sendJson(res, 202, deployment(newId(idPrefixes.deployment)));
    sendJson(res, 404, apiError("not_found"));
  });
  closers.push(s.close);
  return { url: s.url, seen };
}

/** The folder the agent client starts `camp mcp` in, with an app folder `site` inside it. */
function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "camp-mcp-"));
  folders.push(root);
  mkdirSync(join(root, "site"));
  writeFileSync(join(root, "site", "package.json"), '{"name":"x"}');
  writeFileSync(join(root, "site", "server.js"), "console.log(1)");
  writeFileSync(join(root, "site", ".env"), "SECRET=1\n");
  return root;
}

const childEnv = (url: string | null, cfg: string) => ({ ...getDefaultEnvironment(), CAMP_CONFIG_DIR: cfg, ...(url && { CAMP_SERVER: url, CAMP_TOKEN: TOKEN }) });

async function connect(url: string, cwd: string): Promise<McpClient> {
  const mcp = new McpClient({ name: "test", version: "0.0.0" });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [camp, "mcp"], env: childEnv(url, mkdtempSync(join(tmpdir(), "camp-cfg-"))), cwd, stderr: "ignore" }));
  closers.push(() => mcp.close());
  return mcp;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tool results are read loosely in assertions
const structured = (r: unknown) => (r as { structuredContent: Record<string, any> }).structuredContent;

describe("camp mcp", () => {
  it("lists the tools including deploy_folder, and runs whoami against the API", async () => {
    const api = await fakeApi();
    const mcp = await connect(api.url, workspace());
    const names = (await mcp.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["whoami", "deploy_folder", "get_deployment"]));
    const me = await mcp.callTool({ name: "whoami", arguments: {} });
    expect(me.isError).toBeFalsy();
    expect(structured(me)["user"].email).toBe("dev@example.test");
  });

  it("deploys a folder relative to its launch folder: one upload, one deployment, never the .env file", async () => {
    const api = await fakeApi();
    const mcp = await connect(api.url, workspace());
    const r = await mcp.callTool({ name: "deploy_folder", arguments: { project: "site", app: "web", path: "site" } });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    expect(structured(r)["dryRun"]).toBe(false);
    expect(structured(r)["result"].status).toBe("queued");
    const uploads = api.seen.filter((s) => s.method === "POST" && s.path.endsWith("/uploads"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.dryRun).toBe(false);
    expect(uploads[0]!.bytes).toBeGreaterThan(50);
    const created = api.seen.filter((s) => s.method === "POST" && s.path.endsWith("/deployments"));
    expect(created).toHaveLength(1);
    expect(created[0]!.body).toEqual({ uploadId: expect.stringMatching(/^upl_/) });

    await mcp.callTool({ name: "deploy_folder", arguments: { project: "site", app: "web", path: "site", preview_branch: "feature/x" } });
    const last = api.seen.filter((s) => s.method === "POST" && s.path.endsWith("/deployments")).at(-1)!;
    expect(last.body).toMatchObject({ preview: { branch: "feature/x" } });
  });

  it("a dry-run deploy_folder lists the files and uploads and creates nothing", async () => {
    const api = await fakeApi();
    const ws = workspace();
    const mcp = await connect(api.url, ws);
    const r = await mcp.callTool({ name: "deploy_folder", arguments: { project: "site", app: "web", path: join(ws, "site"), dry_run: true } });
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
    const out = structured(r);
    expect(out["dryRun"]).toBe(true);
    expect(out["result"]).toBeNull();
    expect(out["plan"].wouldDo[0].detail.paths.sort()).toEqual(["package.json", "server.js"]);
    expect(out["plan"].warnings.join("\n")).toMatch(/may hold secrets: \.env/);
    expect(api.seen.filter((s) => s.method === "POST" && !s.dryRun)).toEqual([]);
    expect(api.seen.filter((s) => s.path.endsWith("/deployments"))).toEqual([]);
  });

  it("refuses a folder outside the folder it was started in, absolute, with .. or through a symlink", async () => {
    const api = await fakeApi();
    const ws = workspace();
    const other = workspace();
    const start = join(ws, "site");
    try { symlinkSync(other, join(start, "link"), "junction"); } catch { /* no symlink right on this machine */ }
    const mcp = await connect(api.url, start);
    for (const path of [join(other, "site"), "..", "link/site"]) {
      const r = await mcp.callTool({ name: "deploy_folder", arguments: { project: "site", app: "web", path, dry_run: true } });
      expect(r.isError, path).toBe(true);
      expect(JSON.stringify(r.content), path).toMatch(/outside the folder|not a folder/);
    }
    expect(api.seen.filter((s) => s.path.includes("/uploads"))).toEqual([]);
  });

  it("refuses a path that is not a folder, saying why", async () => {
    const api = await fakeApi();
    const ws = workspace();
    const mcp = await connect(api.url, ws);
    for (const path of ["site/server.js", "nothing-here"]) {
      const r = await mcp.callTool({ name: "deploy_folder", arguments: { project: "site", app: "web", path } });
      expect(r.isError).toBe(true);
      expect(JSON.stringify(r.content)).toMatch(/not a folder/);
    }
    expect(api.seen.filter((s) => s.method === "POST")).toEqual([]);
  });

  it("writes nothing but protocol on stdout, logs to stderr without the token, and ends when stdin closes", async () => {
    const api = await fakeApi();
    const child = spawn(process.execPath, [camp, "mcp"], { env: childEnv(api.url, mkdtempSync(join(tmpdir(), "camp-cfg-"))), stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (err += String(d)));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await waitFor(() => out.split("\n").filter(Boolean).length >= 2);
    child.stdin.end();
    expect(await exited).toBe(0);
    const lines = out.split("\n").filter(Boolean);
    for (const l of lines) expect(JSON.parse(l)).toMatchObject({ jsonrpc: "2.0" });
    expect(err).toMatch(/Serving MCP on stdio/);
    expect(err).not.toContain(TOKEN);
    expect(out).not.toContain(TOKEN);
  });

  it("with no login it exits with the CLI's not-signed-in error, serves nothing and prints nothing on stdout", async () => {
    const api = await fakeApi();
    for (const url of [null, api.url]) {
      const env = { ...childEnv(null, mkdtempSync(join(tmpdir(), "camp-cfg-"))), ...(url && { CAMP_SERVER: url }) };
      const child = spawn(process.execPath, [camp, "mcp"], { env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (err += String(d)));
      const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
      expect(code).toBe(3);
      expect(out).toBe("");
      expect(err).toMatch(/no server is configured|not signed in/i);
    }
    expect(api.seen).toEqual([]);
  });
});

async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out waiting for the child's answers");
    await new Promise((r) => setTimeout(r, 25));
  }
}
