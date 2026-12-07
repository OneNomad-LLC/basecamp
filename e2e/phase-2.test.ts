import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { autoAddress } from "../apps/server/src/proxy/address.ts";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 2 (task 2.12), on a throwaway server installed by the real installer, with the real `camp`
// command line as a child process, the way docs/agents/INSTALL.md section 7.1 and 7.2 to 7.4 tell an agent to use it:
//   a plain and a secret variable, then a deploy (the app sees both and no log line holds the secret);
//   a preview from a folder at its own address with its own variable, then removed;
//   a custom domain: added, listed, a verify that fails (see below), removed.
// Slow (it installs a stack and builds with the automatic builder), so it runs only with the one switch:
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-2.test.ts
//
// What it does not do, and why:
//   - A domain that verifies. The installed server resolves names with the machine's own resolver and has no setting to
//     replace it (the resolver is injected only in apps/server/test/domains.test.ts, which covers the passing check and the
//     routes), so only the add and the failed verify run here.
//   - The GitHub flow. The installed server cannot be pointed at the fake GitHub without changing its configuration (the
//     compose file passes no CAMP_GITHUB_* setting) and the connect step needs https, which this install does not have.
//     apps/server/test/github-deploy.e2e.test.ts covers it end to end against the fake.
//   - Where the test stands in for a real network or person, it is what core-loop.test.ts does (see its header): the
//     documentation-range address, a forwarder for `camp`, the owner's setup done by the same POST the page makes.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e2-"));
const configDir = join(tmp, "nd-config"); // a login of its own: never the developer's
const ownerEmail = "owner@example.test";
const ownerPassword = "correct horse battery staple";
// Unique per run: the build's layer cache must not be able to hide a step, and a log is searched for exactly these.
const run = Math.random().toString(36).slice(2, 10);
const secretValue = `secret-${run}-value`;
const plainValue = `plain-${run}`;
const previewPlain = `preview-${run}`;

interface Ran { code: number | null; stdout: string; stderr: string }

function nd(args: string[], o: { cwd?: string; input?: string; token?: string; server?: string } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
  if (o.token) Object.assign(env, { CAMP_TOKEN: o.token, CAMP_SERVER: o.server });
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, "packages/cli/bin/camp.js"), ...args], { cwd: o.cwd ?? tmp, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 20 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.end(o.input ?? "");
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; data: Json });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const deployedUrl = (r: Ran) => events(r).findLast((e) => e.event === "deployed")?.data.url as string;
const get = (host: string, path: string): Promise<Answer> => viaPort(stack.httpPort, host, path);
/** A visitor to an app's address, through Caddy. Retries only when no answer came at all (Docker Desktop's published port). */
async function visit(url: string, path: string): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 4; i++) {
    a = await get(new URL(url).host, path);
    if (!a.error) return a;
    await sleep(500);
  }
  return a;
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 2: variables, a preview from a folder, a custom domain (follows docs/agents/INSTALL.md)", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appId = "";
  let agentToken = ""; // the guide's token: the default scopes
  let elevatedToken = ""; // the owner's, with `domains` and `secrets:read`: what the guide says to ask the person for
  let appUrl = "";
  const app = join(tmp, "env-app");
  const projectArgs = ["--project", "envs", "--app", "env-app"];
  const branch = "feature/login";

  beforeAll(() => stack.prepare(), 300_000);

  afterAll(async () => {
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

  step("1. install, the owner's setup, the agent's token, and an elevated token made as the owner (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: setup, email: ownerEmail, password: ownerPassword }),
    });
    expect(done.status, done.body).toBe(201);

    const made = spawnSync("sh", [join(root, "install/camp-admin"), "token", "create", "--name", "install-agent", "--json"], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
    expect(made.status, made.stderr).toBe(0);
    agentToken = (JSON.parse(made.stdout) as { secret: string }).secret;
    forwarder = await startForwarder(stack.httpPort, publicHost);
    const login = await nd(["login", forwarder.url, "--token-stdin", "--json"], { input: agentToken });
    expect(login.code, why(login)).toBe(0);

    // Guide ("I need an elevated scope"): the person approves in a browser. Here the owner signs in and makes the token, as the dashboard's Tokens page does.
    const headers = { "content-type": "application/json", origin: publicUrl };
    const signIn = await viaPort(stack.httpPort, publicHost, "/v1/auth/sign-in", { method: "POST", headers, body: JSON.stringify({ email: ownerEmail, password: ownerPassword }) });
    expect(signIn.status, signIn.body).toBe(200);
    const cookie = (signIn.headers?.["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
    const token = await viaPort(stack.httpPort, publicHost, "/v1/tokens", {
      method: "POST", headers: { ...headers, cookie },
      body: JSON.stringify({ name: "elevated", scopes: ["deploy", "logs:read", "rollback", "domains", "secrets:read"] }),
    });
    expect(token.status, token.body).toBe(201);
    elevatedToken = (JSON.parse(token.body) as { secret: string }).secret;
    expect(elevatedToken).toMatch(/^camp_/);
  }, 25 * 60_000);

  step("2. a plain and a secret variable, a deploy: the app sees both, and no log line holds the secret (guide 7.1)", async () => {
    cpSync(join(root, "e2e/fixtures/env-app-auto"), app, { recursive: true });
    expect((await nd(["projects", "create", "Envs", "--json"])).code).toBe(0);
    expect((await nd(["apps", "create", "env-app", "--project", "envs", "--json"])).code).toBe(0);

    // A value on the command line is refused, and nothing is sent.
    const argv = await nd(["env", "set", `SECRET_VAR=${secretValue}`, "--secret", ...projectArgs]);
    expect(argv.code, why(argv)).toBe(2);
    expect(argv.stdout + argv.stderr).not.toContain(secretValue);

    const dry = await nd(["env", "set", "PLAIN_VAR", "--dry-run", "--json", ...projectArgs], { input: plainValue });
    expect(dry.code, why(dry)).toBe(0);
    const plain = await nd(["env", "set", "PLAIN_VAR", "--json", ...projectArgs], { input: plainValue });
    expect(plain.code, why(plain)).toBe(0);
    expect(doc(plain).appliesOnNextDeploy).toBe(true);
    const secret = await nd(["env", "set", "SECRET_VAR", "--secret", "--json", ...projectArgs], { input: secretValue });
    expect(secret.code, why(secret)).toBe(0);
    expect(secret.stdout + secret.stderr).not.toContain(secretValue); // set never prints a value

    // Who may read it: the guide's token cannot, the elevated one can.
    const hidden = doc(await nd(["env", "list", "--json", ...projectArgs])).items as { key: string; secret: boolean; value: string | null }[];
    expect(hidden.find((v) => v.key === "PLAIN_VAR")).toMatchObject({ secret: false, value: plainValue });
    expect(hidden.find((v) => v.key === "SECRET_VAR")).toMatchObject({ secret: true, value: null });
    const shown = doc(await nd(["env", "list", "--json", ...projectArgs], { token: elevatedToken, server: forwarder!.url })).items as { key: string; value: string | null }[];
    expect(shown.find((v) => v.key === "SECRET_VAR")!.value).toBe(secretValue);

    const deploy = await nd(["deploy", app, ...projectArgs, "--json"]);
    expect(deploy.code, why(deploy)).toBe(0);
    appId = events(deploy).find((e) => e.event === "created")!.data.app.id;
    const depId = events(deploy).find((e) => e.event === "created")!.data.deployment.id as string;
    appUrl = deployedUrl(deploy);
    expect(appUrl).toBe(`http://${autoAddress({ appSlug: "env-app", projectSlug: "envs", serverIp: publicHost })}`);

    expect((await visit(appUrl, "/plain")).body).toBe(plainValue);
    expect((await visit(appUrl, "/secret")).body).toBe(secretValue);

    // No log line has the secret: not the deploy's own output, not the stored build log, not the running app's log.
    const stored = await nd(["logs", "--deployment", depId, "--tail", "1000"]);
    expect(stored.code, why(stored)).toBe(0);
    expect(stored.stdout).toMatch(/build sees plain: /); // the build did print its line: the secret's was masked, not skipped
    const running = await nd(["logs", "env-app", "--project", "envs", "--tail", "200"]);
    for (const text of [deploy.stdout, deploy.stderr, stored.stdout, running.stdout]) expect(text).not.toContain(secretValue);
  }, 25 * 60_000);

  step("3. a preview from a folder: its own address, its own variable, production untouched; then removed (guide 7.2)", async () => {
    // Every preview of an app shares one set, kept apart from production's.
    const set = await nd(["env", "set", "PLAIN_VAR", "--preview", "--json", ...projectArgs], { input: previewPlain });
    expect(set.code, why(set)).toBe(0);
    const prod = doc(await nd(["env", "list", "--json", ...projectArgs])).items as { key: string; value: string | null }[];
    expect(prod.find((v) => v.key === "PLAIN_VAR")!.value).toBe(plainValue);

    const dry = await nd(["deploy", app, ...projectArgs, "--preview", branch, "--dry-run", "--json"]);
    expect(dry.code, why(dry)).toBe(0);
    const deploy = await nd(["deploy", app, ...projectArgs, "--preview", branch, "--json"]);
    expect(deploy.code, why(deploy)).toBe(0);
    const previewUrl = deployedUrl(deploy);
    expect(previewUrl).toBe(`http://${autoAddress({ appSlug: "env-app", projectSlug: "envs", serverIp: publicHost, previewBranch: branch })}`);
    expect(previewUrl).not.toBe(appUrl);
    expect((await visit(previewUrl, "/plain")).body).toBe(previewPlain);
    expect((await visit(appUrl, "/plain")).body).toBe(plainValue); // production still has its own

    const list = doc(await nd(["previews", "list", "--json", ...projectArgs])).items as { branch: string; url: string }[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ branch, url: previewUrl });

    // Removing asks for --yes without a terminal.
    const refused = await nd(["previews", "rm", branch, ...projectArgs]);
    expect(refused.code, why(refused)).toBe(2);
    const rm = await nd(["previews", "rm", branch, "--yes", "--json", ...projectArgs]);
    expect(rm.code, why(rm)).toBe(0);
    expect(doc(await nd(["previews", "list", "--json", ...projectArgs])).items).toHaveLength(0);
    await until("the preview's address to stop answering", 30, async () => (await visit(previewUrl, "/plain")).body !== previewPlain); // an unknown name is answered by the server (its dashboard), not the app
    expect((await visit(appUrl, "/plain")).body).toBe(plainValue);
  }, 25 * 60_000);

  step("4. a custom domain: added with its record, listed pending, a verify that does not pass (exit 0, check.passed false), removed (guide 7.3)", async () => {
    const domain = `shop-${run}.example.com`;
    const as = { token: elevatedToken, server: forwarder!.url };
    // The guide's own token has no `domains` scope.
    const denied = await nd(["domains", "add", domain, ...projectArgs]);
    expect(denied.code, why(denied)).toBe(4);

    const added = await nd(["domains", "add", domain, "--json", ...projectArgs], as);
    expect(added.code, why(added)).toBe(0);
    expect(doc(added)).toMatchObject({ hostname: domain, status: "pending", record: { type: "A", value: publicHost } });
    const listed = doc(await nd(["domains", "list", "--json", ...projectArgs], as)).items as { hostname: string; status: string }[];
    expect(listed).toEqual([expect.objectContaining({ hostname: domain, status: "pending" })]);

    // Nothing points at this server, so it is not verified; that is an answer, not an error.
    const verify = await nd(["domains", "verify", domain, "--json", ...projectArgs], as);
    expect(verify.code, why(verify)).toBe(0);
    expect(doc(verify)).toMatchObject({ check: { passed: false, expected: expect.any(String) }, domain: { status: "pending" } });
    expect((await get(domain, "/plain")).body).not.toBe(plainValue); // not routed to the app

    expect((await nd(["domains", "rm", domain, "--yes", "--json", ...projectArgs], as)).code).toBe(0);
    expect(doc(await nd(["domains", "list", "--json", ...projectArgs], as)).items).toHaveLength(0);
  }, 120_000);
});
