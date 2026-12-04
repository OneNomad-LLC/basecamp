import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client as McpClient, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 3 (task 3.8), on a throwaway server installed by the real installer: an agent works through MCP,
// the way docs/agents/MCP.md tells it to.
//   LOCAL (`camp mcp` over stdio, the real CLI as a child process, with the token in CAMP_TOKEN): create_project and create_app
//     (a dry run first), then deploy_folder of a copy of the sample app that listens on 4000 while the app is set to 3000 (the
//     install guide's wrong-port edit). The deploy fails; get_deployment says kind `wrong_port` with the next action; update_app
//     sets port 4000 (dry run, then for real); redeploy; it goes live and answers at its address.
//   REMOTE (`POST /mcp` on the installed server, Streamable HTTP with the same token, through the forwarder): the tool list has no
//     deploy_folder (the local tool), whoami, get_deployment (the same failure and the same live deployment), redeploy, and the
//     dry-run rollback (a plan that changes nothing). list_audit_events is out of the agent token's scope (missing_scope); a
//     second token with `audit:read` reads the steps the agent took, under the agent's token.
// Why deploy_folder is local: a remote endpoint cannot read the agent's folders, so the first deploy of a folder goes through
// `camp mcp`, as the guide says.
// Slow (it installs a stack and builds with the automatic builder), so it runs only with the one switch:
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/mcp.test.ts
// Where the test stands in for a real network or person, it is what core-loop.test.ts does: the documentation-range address, a
// forwarder in front of Caddy's published port, the owner's setup done by the same POST the page makes.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e3-"));
const ownerEmail = "owner@example.test";
const ownerPassword = "correct horse battery staple";
const camp = join(root, "packages/cli/bin/camp.js");

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- tool results are read loosely in assertions
type Json = Record<string, any>;
const structured = (r: unknown) => (r as { structuredContent: Json }).structuredContent;
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const why = (r: unknown) => JSON.stringify(r).slice(0, 2000);

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 3: an agent deploys, diagnoses and fixes an app over MCP (follows docs/agents/MCP.md)", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appId = "";
  let agentToken = "";
  let agentTokenId = "";
  let auditToken = "";
  let local: McpClient | undefined;
  let remote: McpClient | undefined;
  let auditor: McpClient | undefined;
  const dep = { failed: "", live: "", again: "" };
  let appUrl = "";
  const workspace = join(tmp, "workspace"); // where the agent client starts `camp mcp`
  const appFolder = join(workspace, "sample-app");
  const call = (c: McpClient | undefined, name: string, args: Record<string, unknown> = {}) => c!.callTool({ name, arguments: args });
  const visit = async (path: string): Promise<Answer> => {
    let a: Answer = { body: "" };
    for (let i = 0; i < 4; i++) {
      a = await viaPort(stack.httpPort, new URL(appUrl).host, path);
      if (!a.error) return a;
      await sleep(500);
    }
    return a;
  };
  /** Polls get_deployment, as the guide tells an agent to, until the deployment is live or failed. */
  const settle = (c: McpClient | undefined, id: string) =>
    until(`deployment ${id} to finish`, 20 * 60, async () => {
      const r = await call(c, "get_deployment", { deployment_id: id });
      expect(isError(r), why(r)).toBe(false);
      const d = structured(r);
      return d.status === "live" || d.status === "failed" ? d : undefined;
    });

  beforeAll(() => stack.prepare(), 300_000);

  afterAll(async () => {
    for (const c of [local, remote, auditor]) await c?.close().catch(() => undefined);
    forwarder?.close();
    if (appId) {
      const containers = docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
    }
    docker(["rm", "-f", names.server]); // the server first, so it cannot start a build or a container while the rest goes
    if (appId) {
      const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${appId}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
      for (const ref of refs) docker(["rmi", "--no-prune", ref]);
      docker(["volume", "rm", `nomad-buildcache-${appId}`]);
    }
    stack.removeStack();
    rmSync(tmp, { recursive: true, force: true });
  }, 180_000);

  step("1. install, the owner's setup, the agent's token (camp-admin) and a token with audit:read (as the dashboard makes it)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const headers = { "content-type": "application/json", origin: publicUrl };
    const done = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", { method: "POST", headers, body: JSON.stringify({ setupToken: setup, email: ownerEmail, password: ownerPassword }) });
    expect(done.status, done.body).toBe(201);

    // MCP.md: "camp-admin token create" on the server makes the agent's token, with the default scopes.
    const made = spawnSync("sh", [join(root, "install/camp-admin"), "token", "create", "--name", "mcp-agent", "--json"], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
    expect(made.status, made.stderr).toBe(0);
    const parsed = JSON.parse(made.stdout) as { secret: string; token: { id: string } };
    agentToken = parsed.secret;
    agentTokenId = parsed.token.id;
    forwarder = await startForwarder(stack.httpPort, publicHost);

    // MCP.md: an elevated scope is the owner's to give, from the dashboard's Tokens page (a browser session).
    const signIn = await viaPort(stack.httpPort, publicHost, "/v1/auth/sign-in", { method: "POST", headers, body: JSON.stringify({ email: ownerEmail, password: ownerPassword }) });
    expect(signIn.status, signIn.body).toBe(200);
    const cookie = (signIn.headers?.["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
    const token = await viaPort(stack.httpPort, publicHost, "/v1/tokens", { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ name: "auditor", scopes: ["audit:read"] }) });
    expect(token.status, token.body).toBe(201);
    auditToken = (JSON.parse(token.body) as { secret: string }).secret;
  }, 25 * 60_000);

  step("2. connect: remote over Streamable HTTP with the bearer token (no deploy_folder) and local over stdio (with it)", async () => {
    const url = new URL("/mcp", forwarder!.url);
    remote = new McpClient({ name: "e2e-remote", version: "0.0.0" });
    await remote.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => agentToken } }));
    auditor = new McpClient({ name: "e2e-auditor", version: "0.0.0" });
    await auditor.connect(new StreamableHTTPClientTransport(url, { authProvider: { token: async () => auditToken } }));

    mkdirSync(workspace, { recursive: true });
    cpSync(join(root, "e2e/fixtures/sample-app"), appFolder, { recursive: true });
    // The install guide's wrong-port edit: the app listens on 4000 whatever PORT says, while the platform will say 3000.
    const file = join(appFolder, "server.js");
    const src = readFileSync(file, "utf8");
    expect(src).toContain("Number(process.env.PORT ?? 3000)");
    writeFileSync(file, src.replace("Number(process.env.PORT ?? 3000)", "4000"));
    writeFileSync(join(appFolder, ".env"), "SECRET_FOR_TEST=never-sent\n"); // a file that may hold secrets: deploy_folder must leave it out

    local = new McpClient({ name: "e2e-local", version: "0.0.0" });
    await local.connect(new StdioClientTransport({
      command: process.execPath, args: [camp, "mcp"], cwd: workspace, stderr: "ignore",
      env: { ...getDefaultEnvironment(), CAMP_CONFIG_DIR: join(tmp, "nd-config"), CAMP_SERVER: forwarder!.url, CAMP_TOKEN: agentToken },
    }));

    const remoteTools = (await remote.listTools()).tools.map((t) => t.name);
    const localTools = (await local.listTools()).tools.map((t) => t.name);
    expect(remoteTools).toContain("create_app");
    expect(remoteTools).not.toContain("deploy_folder");
    expect(localTools).toContain("deploy_folder");
    expect(localTools.filter((n) => n !== "deploy_folder").sort()).toEqual([...remoteTools].sort());

    for (const c of [remote, local]) {
      const me = await call(c, "whoami");
      expect(isError(me), why(me)).toBe(false);
      expect(structured(me).user).toMatchObject({ email: ownerEmail });
      expect(structured(me).token.scopes).toEqual(["deploy", "logs:read", "rollback"]);
    }
  }, 60_000);

  step("3. local: create_project and create_app (a dry run changes nothing), then deploy_folder: the dry run lists files and leaves the .env out, the real one fails on the port", async () => {
    const dryProject = await call(local, "create_project", { name: "Mcp Demo", dry_run: true });
    expect(isError(dryProject), why(dryProject)).toBe(false);
    expect(structured(dryProject)).toMatchObject({ dryRun: true, result: null });
    expect(structured(await call(local, "list_projects")).items).toHaveLength(0);

    const project = await call(local, "create_project", { name: "Mcp Demo" });
    expect(isError(project), why(project)).toBe(false);
    expect(structured(project).result.slug).toBe("mcp-demo");
    const created = await call(local, "create_app", { project: "mcp-demo", name: "Sample App" }); // the default port, 3000
    expect(isError(created), why(created)).toBe(false);
    appId = structured(created).result.id;
    expect(structured(created).result.port).toBe(3000);

    const folder = { project: "mcp-demo", app: "sample-app", path: "sample-app" };
    const plan = await call(local, "deploy_folder", { ...folder, dry_run: true });
    expect(isError(plan), why(plan)).toBe(false);
    const packed = structured(plan).plan.wouldDo.find((a: { action: string }) => a.action === "pack folder");
    expect(packed.detail.paths).toContain("server.js");
    expect(packed.detail.paths).not.toContain(".env");
    expect(structured(plan).plan.warnings.join("\n")).toMatch(/may hold secrets/);

    const queued = await call(local, "deploy_folder", folder);
    expect(isError(queued), why(queued)).toBe(false);
    dep.failed = structured(queued).result.id;
    const failed = await settle(local, dep.failed);
    expect(failed.status).toBe("failed");
  }, 25 * 60_000);

  step("4. the failure says what is wrong and what to do (kind wrong_port, next action), over local and over remote", async () => {
    for (const c of [local, remote]) {
      const r = await call(c, "get_deployment", { deployment_id: dep.failed });
      expect(isError(r), why(r)).toBe(false);
      const { failure } = structured(r);
      expect(failure.step).toBe("health_check");
      expect(failure.kind).toBe("wrong_port");
      expect(failure.nextAction).toEqual(expect.any(String));
      expect(failure.lastLines.join("\n")).toContain("listening on 0.0.0.0:4000");
      expect((r as { content: { text: string }[] }).content[0]!.text).toContain("wrong_port"); // the text a text-only client shows
    }
    const logs = await call(local, "get_build_logs", { deployment_id: dep.failed });
    expect(isError(logs), why(logs)).toBe(false);
  }, 60_000);

  step("5. local: update_app sets port 4000 (a dry run first), redeploy, it goes live and answers", async () => {
    const dry = await call(local, "update_app", { project: "mcp-demo", app: "sample-app", port: 4000, dry_run: true });
    expect(isError(dry), why(dry)).toBe(false);
    expect(structured(dry)).toMatchObject({ dryRun: true, result: null });
    expect(structured(await call(local, "get_app", { project: "mcp-demo", app: "sample-app" })).port).toBe(3000); // still

    const set = await call(local, "update_app", { project: "mcp-demo", app: "sample-app", port: 4000 });
    expect(isError(set), why(set)).toBe(false);
    expect(structured(set).result.port).toBe(4000);

    const queued = await call(local, "redeploy", { project: "mcp-demo", app: "sample-app" });
    expect(isError(queued), why(queued)).toBe(false);
    dep.live = structured(queued).result.id;
    expect(dep.live).not.toBe(dep.failed);
    const live = await settle(local, dep.live);
    expect(live.status, why(live.failure)).toBe("live");
    appUrl = live.url as string;
    expect(appUrl).toMatch(/^https?:\/\//);
    expect((await visit("/")).body).toBe("hello from sample-app v1\n");
  }, 25 * 60_000);

  step("6. remote: the same deployment, a second redeploy, and the dry-run rollback names the version it would restore and changes nothing", async () => {
    const got = await call(remote, "get_deployment", { deployment_id: dep.live });
    expect(structured(got)).toMatchObject({ id: dep.live, status: "live", url: appUrl });

    const queued = await call(remote, "redeploy", { project: "mcp-demo", app: "sample-app" });
    expect(isError(queued), why(queued)).toBe(false);
    dep.again = structured(queued).result.id;
    expect((await settle(remote, dep.again)).status).toBe("live");

    const plan = await call(remote, "rollback", { project: "mcp-demo", app: "sample-app", dry_run: true });
    expect(isError(plan), why(plan)).toBe(false);
    expect(structured(plan)).toMatchObject({ dryRun: true, result: null });
    expect(JSON.stringify(structured(plan).plan)).toContain(dep.live); // the version that would come back
    const after = await call(remote, "get_deployment", { deployment_id: dep.again });
    expect(structured(after).status).toBe("live"); // nothing was rolled back
    expect((await visit("/")).body).toBe("hello from sample-app v1\n");
  }, 25 * 60_000);

  step("7. audit: the agent's token lacks audit:read (missing_scope); a token with it sees the agent's steps under the agent's token", async () => {
    const denied = await call(remote, "list_audit_events");
    expect(isError(denied), why(denied)).toBe(true);
    expect(structured(denied).code).toBe("missing_scope");
    expect(JSON.stringify(structured(denied))).toContain("audit:read");

    const r = await call(auditor, "list_audit_events", { actor_token: agentTokenId, limit: 100 });
    expect(isError(r), why(r)).toBe(false);
    const items = structured(r).items as { action: string; actor: { type: string; tokenId: string } }[];
    expect(items.length).toBeGreaterThan(0);
    for (const e of items) expect(e.actor).toMatchObject({ type: "token", tokenId: agentTokenId });
    const actions = items.map((e) => e.action);
    for (const a of ["project.create", "app.create", "app.update", "deployment.create"]) expect(actions, a).toContain(a);
    expect(actions).not.toContain("deployment.rollback"); // the dry run was only a plan
    expect(actions.filter((a) => a === "deployment.create").length).toBe(3); // the folder, the redeploy after the fix, the second redeploy
  }, 60_000);
});
