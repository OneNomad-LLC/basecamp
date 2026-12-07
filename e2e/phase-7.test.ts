import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { codeAtStep, stepAt } from "../apps/server/src/auth/totp.ts";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";
import { publishBrokenRelease, startReceiver, startRequestLoop } from "./helpers.ts";

// The end-to-end test of phase 7 (task 7.8): people, two-factor sign-in, notifications, usage and an upgrade with a rollback, on one real install made by the
// real installer, with the real `camp` (the dashboard's own API calls stand in for the pages: the invite page, Account and the sign-in page):
//   the owner makes a project and invites a developer and a viewer; both accept through the invite page's API. The developer turns on two-factor sign-in, signs out and in
//   again with password plus code, makes a token for themself and deploys a small app; the viewer is refused a deploy and the variables.
//   The owner allows private webhook targets (the receiver is on this machine), adds a JSON channel; a deploy with a wrong port fails and the receiver gets one deploy.failed
//   with the app and the diagnosis. With the switch off, the same address is refused when the channel is saved.
//   The app's usage has a sample with memory in use. Then an upgrade to a newly built version runs while requests go to the app (none fails), and a published image that dies
//   at start rolls back (exit 34) with the app still answering; the people, the channel and the app are all still there.
// Slow (an install, a build, two upgrades): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-7.test.ts
//
// Where the test stands in for something real: the same stand-ins as core-loop.test.ts (documentation-range address, a forwarder for `camp`, the owner's setup
// done by the page's POST); the pages' API calls above; the receiver is a server of this process, reached from the server container as host.docker.internal
// (Docker Desktop) or, on a Linux runner, the apps network's gateway. Not covered: email channels, Slack or Discord formats, a real authenticator app, and the app-down monitor.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names, id } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e7-"));
const configDir = join(tmp, "nd-config"); // the owner's login of its own: never the developer's
const password = "correct horse battery staple";
const email = { owner: "owner@example.test", dev: "dev@example.test", viewer: "viewer@example.test" };
const nodeImage = "node:24.23.0-bookworm-slim";
const appBody = "hello from sample-app v1\n"; // e2e/fixtures/sample-app
const registryPort = 30000 + Math.floor(Math.random() * 10000);
const registryName = `${id}-registry`;
// The checkout's version may be a pre-release (0.1.0-beta.1): the next two are the patch numbers after its three numbers, which sort above it.
const v0 = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const [major, minor, patch] = v0.split("-")[0]!.split(".").map(Number) as [number, number, number];
const v1 = `${major}.${minor}.${patch + 1}`, v2 = `${major}.${minor}.${patch + 2}`;
const image = (v: string) => `${id}-server:${v}`;

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l) as { event: string; data: Json }]; } catch { return []; } }); // an error document is not an event
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const errorOf = (r: Ran) => (JSON.parse(r.stdout) as { error: Json }).error;

let server = ""; // the forwarder's address, once there is one
/** The real `camp`. Without `token` it is the owner's saved login; with one, that person's token for the same server. */
function nd(args: string[], o: { cwd?: string; input?: string; token?: string } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
  if (o.token) Object.assign(env, { CAMP_TOKEN: o.token, CAMP_SERVER: server });
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(root, "packages/cli/bin/camp.js"), ...args], { cwd: o.cwd ?? tmp, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 25 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.end(o.input ?? "");
  });
}

/** A call to the server's API as a page of the dashboard makes it (Caddy's published port, asked again when no answer came at all). `cookie` is a signed-in session. */
async function api(method: string, path: string, body?: unknown, cookie?: string): Promise<Answer & { json: Json }> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 5; i++) {
    a = await viaPort(stack.httpPort, publicHost, path, { method, headers: { ...(body !== undefined && { "content-type": "application/json" }), origin: publicUrl, ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!a.error) break;
    await sleep(1000);
  }
  let json: Json = {};
  try { json = JSON.parse(a.body) as Json; } catch { /* not JSON */ }
  return { ...a, json };
}
const cookieOf = (a: Answer) => (a.headers?.["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
/** A code the server has not seen: the next 30-second step, which the server accepts one step ahead and which is later than any step used before (a code works once). */
const nextCode = (secret: string) => codeAtStep(secret, stepAt(new Date()) + 1);

const startedAt = (container: string) => docker(["inspect", "-f", "{{.Id}} {{.State.StartedAt}}", container]).stdout.trim();
const health = async () => JSON.parse((await viaPort(stack.httpPort, publicHost, "/v1/health")).body || "{}") as { status?: string; version?: string };
const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 7: people, two-factor, notifications, usage and an upgrade with a rollback on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined;
  let projectId = "";
  let appId = "";
  let appHost = "";
  let appContainer = "";
  let ownerCookie = "";
  let ownerToken = "";
  let devToken = "", viewerToken = "";
  let devSecret = "";
  let devCookie = "";
  const app = join(tmp, "sample-app");
  const projectArgs = ["--project", "team"];
  const appArgs = ["--project", "team", "--app", "sample-app"];
  const hookPath = `/hook-${Math.random().toString(36).slice(2, 10)}`;
  let hookUrl = "";
  let membersBefore = "";

  const interrupted = () => { cleanUp(); };
  /** Removes what this run made on the Docker daemon and nothing else. Safe to run twice and with nothing there. */
  function cleanUp() {
    docker(["rm", "-f", names.server, registryName]); // the server first, so it cannot start a build or a container while the rest goes
    const onNets = [names.apps, `${id}-build`].flatMap((n) => docker(["ps", "-aq", "--filter", `network=${n}`]).stdout.split(/\s+/).filter(Boolean));
    const byApp = appId ? docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.split(/\s+/).filter(Boolean) : [];
    const all = [...new Set([...onNets, ...byApp])];
    if (all.length) docker(["rm", "-f", ...all]);
    if (appId) {
      const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${appId}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
      for (const ref of refs) docker(["rmi", "--no-prune", ref]);
      docker(["volume", "rm", `nomad-buildcache-${appId}`]);
    }
    stack.removeStack();
    // Only the images this run named (its install's own prefix, and the pushed copy); never `nomad-server:*`, which other work on this Docker uses.
    const mine = docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r.startsWith(`${id}-server:`) || r.startsWith(`localhost:${registryPort}/`));
    for (const ref of mine) docker(["rmi", "--no-prune", ref]);
  }

  beforeAll(() => {
    stack.prepare();
    process.once("exit", interrupted);
    process.once("SIGINT", () => { interrupted(); process.exit(130); });
    process.once("SIGTERM", () => { interrupted(); process.exit(143); });
  }, 600_000);

  afterAll(async () => {
    forwarder?.close();
    receiver?.close();
    if (!process.env.CAMP_E2E_KEEP) { cleanUp(); rmSync(tmp, { recursive: true, force: true }); } // CAMP_E2E_KEEP=1 leaves the install for a look at what failed: remove it yourself
    process.removeListener("exit", interrupted);
  }, 600_000);

  step("1. install, the owner's setup, a login with the elevated scope the invites need, a project (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    expect(first.json).toMatchObject({ ok: true, version: v0 });
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await api("POST", "/v1/auth/setup", { setupToken: setup, email: email.owner, password });
    expect(done.status, done.body).toBe(201);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    server = forwarder.url;
    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "7200"]).status).toBe(0);

    // The owner signs in as the page does and makes the token the dashboard's Tokens page would: the guide's "I need an elevated scope".
    const signIn = await api("POST", "/v1/auth/sign-in", { email: email.owner, password });
    expect(signIn.status, signIn.body).toBe(200);
    ownerCookie = cookieOf(signIn);
    const made = await api("POST", "/v1/tokens", { name: "owner-cli", scopes: ["deploy", "logs:read", "rollback", "members:manage"] }, ownerCookie);
    expect(made.status, made.body).toBe(201);
    ownerToken = made.json.secret as string;
    const login = await nd(["login", server, "--token-stdin", "--json"], { input: ownerToken });
    expect(login.code, why(login)).toBe(0);

    const project = await nd(["projects", "create", "Team", "--json"]);
    expect(project.code, why(project)).toBe(0);
    projectId = doc(project).id as string;
    expect(projectId).toMatch(/^prj_/);
  }, 25 * 60_000);

  step("2. the owner invites a developer and a viewer; each accepts through the invite page's API and is signed in (guide: people)", async () => {
    const links: Record<string, string> = {};
    for (const [who, role] of [["dev", "developer"], ["viewer", "viewer"]] as const) {
      const r = await nd(["invites", "create", email[who], ...projectArgs, "--role", role, "--json"]);
      expect(r.code, why(r)).toBe(0);
      expect(doc(r).projects).toEqual([expect.objectContaining({ role })]);
      links[who] = (doc(r).link as string).split("#token=")[1]!;
    }
    const waiting = doc(await nd(["invites", "list", "--json"])).items as { email: string }[];
    expect(waiting.map((i) => i.email).sort()).toEqual([email.dev, email.viewer]);

    const cookies: Record<string, string> = {};
    for (const who of ["dev", "viewer"] as const) {
      const preview = await api("POST", "/v1/invites/preview", { token: links[who] });
      expect(preview.status, preview.body).toBe(200);
      expect(preview.json).toMatchObject({ email: email[who], accountExists: false, projects: [expect.objectContaining({ slug: "team" })] });
      const accepted = await api("POST", "/v1/invites/accept", { token: links[who], password });
      expect(accepted.status, accepted.body).toBe(201);
      cookies[who] = cookieOf(accepted);
      expect(cookies[who]).not.toBe("");
      // A link works once.
      expect((await api("POST", "/v1/invites/accept", { token: links[who], password })).json.code).toBe("invite_invalid");
    }
    expect(doc(await nd(["invites", "list", "--json"])).items).toEqual([]);
    const members = doc(await nd(["members", "list", ...projectArgs, "--json"])).items as { email?: string; user?: { email: string }; role: string }[];
    membersBefore = members.map((m) => `${m.email ?? m.user?.email}:${m.role}`).sort().join(",");
    expect(membersBefore).toContain(`${email.dev}:developer`);
    expect(membersBefore).toContain(`${email.viewer}:viewer`);

    // The viewer's token (its own, for this project only), made from their session.
    const v = await api("POST", "/v1/tokens", { name: "viewer-cli", projectIds: [projectId] }, cookies.viewer);
    expect(v.status, v.body).toBe(201);
    viewerToken = v.json.secret as string;
    devCookie = cookies.dev!;
  }, 5 * 60_000);

  step("3. the developer turns on two-factor sign-in, signs out, and signs in again with password plus code", async () => {
    const started = await api("POST", "/v1/account/two-factor/start", undefined, devCookie);
    expect(started.status, started.body).toBe(200);
    devSecret = started.json.secret as string;
    expect(started.json.uri).toContain("otpauth://totp/");
    const confirmed = await api("POST", "/v1/account/two-factor/confirm", { code: codeAtStep(devSecret, stepAt(new Date())) }, devCookie);
    expect(confirmed.status, confirmed.body).toBe(200);
    expect(confirmed.json.recoveryCodes).toHaveLength(10);

    expect((await api("POST", "/v1/auth/sign-out", undefined, devCookie)).status).toBeLessThan(300);
    expect((await api("GET", "/v1/auth/me", undefined, devCookie)).status, "the old session is gone").toBe(401);

    // The password alone gets no session, only a challenge.
    const first = await api("POST", "/v1/auth/sign-in", { email: email.dev, password });
    expect(first.status, first.body).toBe(401);
    expect(first.json).toMatchObject({ code: "two_factor_required", detail: { challenge: expect.any(String) } });
    expect(first.headers?.["set-cookie"]).toBeUndefined();
    const challenge = first.json.detail.challenge as string;
    expect((await api("POST", "/v1/auth/sign-in/two-factor", { challenge, code: "000000" })).json.code).toBe("two_factor_invalid");
    const second = await api("POST", "/v1/auth/sign-in/two-factor", { challenge, code: nextCode(devSecret) });
    expect(second.status, second.body).toBe(200);
    devCookie = cookieOf(second);
    expect((await api("GET", "/v1/auth/me", undefined, devCookie)).status).toBe(200);
    // The owner's reset is not needed and not used here; the viewer never turned it on and signs in with the password alone.
    expect((await api("POST", "/v1/auth/sign-in", { email: email.viewer, password })).status).toBe(200);

    const made = await api("POST", "/v1/tokens", { name: "dev-cli", projectIds: [projectId] }, devCookie);
    expect(made.status, made.body).toBe(201);
    devToken = made.json.secret as string;
  }, 5 * 60_000);

  step("4. the developer deploys a small app with `camp deploy`; the viewer is refused a deploy and the variables", async () => {
    cpSync(join(root, "e2e/fixtures/sample-app"), app, { recursive: true });
    // Making an app needs the admin role: the owner makes it, the developer deploys to it.
    const made = await nd(["apps", "create", "sample-app", ...projectArgs, "--json"]);
    expect(made.code, why(made)).toBe(0);
    appId = doc(made).id as string;
    const deploy = await nd(["deploy", app, ...appArgs, "--json"], { token: devToken });
    expect(deploy.code, why(deploy)).toBe(0);
    appHost = new URL(events(deploy).findLast((e) => e.event === "deployed")!.data.url as string).host;
    const answer = await viaPort(stack.httpPort, appHost, "/");
    expect(answer.status, answer.error).toBe(200);
    expect(answer.body).toBe(appBody);
    appContainer = docker(["ps", "-q", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.trim().split("\n")[0]!;
    expect(appContainer).not.toBe("");

    // The viewer sees the project and the app, and nothing else: no deploy, no variables.
    const apps = await nd(["apps", "list", ...projectArgs, "--json"], { token: viewerToken });
    expect(apps.code, why(apps)).toBe(0);
    const refused = await nd(["deploy", app, ...appArgs, "--json"], { token: viewerToken });
    expect(refused.code, why(refused)).toBe(4);
    expect(errorOf(refused).detail.reason).toBe("role_too_low");
    const vars = await nd(["env", "list", ...appArgs, "--json"], { token: viewerToken });
    expect(vars.code, why(vars)).toBe(4);
    expect(errorOf(vars).detail.reason).toBe("role_too_low");
    expect((await nd(["env", "list", ...appArgs, "--json"], { token: devToken })).code).toBe(0);
  }, 30 * 60_000);

  step("5. a webhook to a private address is refused until the owner allows it; then a failed deploy reaches the receiver once, with the app and the diagnosis", async () => {
    receiver = await startReceiver();
    const host = onHost ? docker(["network", "inspect", names.apps, "-f", "{{(index .IPAM.Config 0).Gateway}}"]).stdout.trim() : "host.docker.internal";
    hookUrl = `http://${host}:${receiver.port}${hookPath}`;

    // The switch is off: the address is on a private network, so saving the channel is refused, and nothing is saved.
    const refused = await nd(["notify", "channels", "add", "ops", "--webhook-stdin", "--format", "json", ...projectArgs, "--json"], { input: hookUrl });
    expect(refused.code, why(refused)).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toMatch(/private network/);
    expect(doc(await nd(["notify", "channels", "list", ...projectArgs, "--json"])).items).toEqual([]);

    const allowed = await nd(["notify", "settings", "--allow-private-targets", "--json"]);
    expect(allowed.code, why(allowed)).toBe(0);
    expect(doc(allowed)).toMatchObject({ allowPrivateWebhookTargets: true });
    const added = await nd(["notify", "channels", "add", "ops", "--webhook-stdin", "--format", "json", ...projectArgs, "--json"], { input: hookUrl });
    expect(added.code, why(added)).toBe(0);
    const test = await nd(["notify", "channels", "test", "ops", ...projectArgs, "--json"]);
    expect(test.code, why(test)).toBe(0);
    await until("the test message at the receiver", 60, () => receiver!.posts.length > 0);
    receiver.posts.length = 0;

    // The developer's deploy with the wrong port: the app listens on 4000, not on PORT.
    const file = join(app, "server.js");
    writeFileSync(file, readFileSync(file, "utf8").replace("Number(process.env.PORT ?? 3000)", "4000"));
    const run = await nd(["deploy", app, ...appArgs, "--json"], { token: devToken });
    expect(run.code, why(run)).toBe(7);
    const failure = events(run).findLast((e) => e.event === "failed")!.data.failure as Json;
    expect(failure.kind).toBe("wrong_port");

    await until("the deploy.failed message at the receiver", 90, () => receiver!.posts.length > 0);
    await sleep(15_000); // a second delivery of the same event, if there were one, would be tried within this time
    expect(receiver.posts).toHaveLength(1);
    const post = receiver.posts[0]!;
    expect(post.event).toBe("deploy.failed");
    expect(JSON.stringify(post.app)).toContain("sample-app");
    expect(post.detail).toMatchObject({ kind: "wrong_port" });
    expect(JSON.stringify(post)).toContain(failure.summary ?? failure.kind);
    const deliveries = doc(await nd(["notify", "deliveries", ...projectArgs, "--json"])).items as { event: string; status: string }[];
    expect(deliveries.filter((d) => d.event === "deploy.failed").map((d) => d.status)).toEqual(["sent"]);
    expect((await viaPort(stack.httpPort, appHost, "/")).body, "the live version kept serving").toBe(appBody);
  }, 20 * 60_000);

  step("6. usage: the app has a sample with memory in use (a round every minute)", async () => {
    const sample = await until("a usage sample of the app", 6 * 60, async () => {
      const r = await nd(["usage", ...appArgs, "--json"], { token: viewerToken }); // a viewer may see usage
      if (r.code !== 0) throw new Error(why(r));
      const u = doc(r) as { points: { memoryBytes: number }[]; latest: { memoryBytes: number; memoryLimitBytes: number } | null };
      return u.latest && u.latest.memoryBytes > 0 ? u : false;
    });
    expect(sample.points.length).toBeGreaterThan(0);
    expect(sample.latest!.memoryLimitBytes).toBeGreaterThan(0);
  }, 10 * 60_000);

  step("7. upgrade to a newly built version while requests run: none fails; a published image that dies at start rolls back (exit 34) and the app keeps answering", async () => {
    const projectsBefore = sql("select string_agg(name, ',' order by name) from project");
    const stop1 = startRequestLoop(names, appHost, appBody);
    await sleep(2000);
    const up = stack.install(["--version", v1]);
    await sleep(2000);
    const tally = await stop1();
    expect(up.code, up.stderr.slice(-3000)).toBe(0);
    expect(up.json).toMatchObject({ ok: true, upgraded: true, fromVersion: v0, version: v1, rolledBack: false });
    expect(tally.bad, JSON.stringify(tally)).toBe(0);
    expect(tally.closed, JSON.stringify(tally)).toBe(0);
    expect(tally.ok).toBeGreaterThan(20);
    expect((await health()).version).toBe(v1);

    const remote = await publishBrokenRelease({ base: image(v1), version: v2, dir: join(tmp, "broken"), registryName, registryPort, localTag: image(v2) });
    const before = { postgres: startedAt(names.postgres), caddy: startedAt(names.caddy), app: startedAt(appContainer), serverImage: docker(["inspect", "-f", "{{.Image}}", names.server]).stdout.trim() };
    const stop2 = startRequestLoop(names, appHost, appBody);
    await sleep(2000);
    const bad = stack.install(["--version", v2, "--image", remote], {}, { noBuild: true });
    await sleep(2000);
    const tally2 = await stop2();
    expect(bad.code, bad.stderr.slice(-3000)).toBe(34);
    expect(bad.json).toMatchObject({ ok: false, error: { code: "upgrade_rolled_back" }, upgrade: { from: v1, to: v2, rolledBack: true } });
    expect(tally2.bad, JSON.stringify(tally2)).toBe(0);
    expect(tally2.closed, JSON.stringify(tally2)).toBe(0);
    expect(tally2.ok).toBeGreaterThan(20);
    await until("the old server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", names.server]).stdout.trim() === "healthy");
    expect((await health()).version).toBe(v1);
    expect(docker(["inspect", "-f", "{{.Image}}", names.server]).stdout.trim()).toBe(before.serverImage);
    expect(sql("select to_regclass('public.upgrade_marker') is null")).toBe("t");
    expect(sql("select string_agg(name, ',' order by name) from project")).toBe(projectsBefore);
    expect(startedAt(names.postgres)).toBe(before.postgres);
    expect(startedAt(names.caddy)).toBe(before.caddy);
    expect(startedAt(appContainer)).toBe(before.app);
  }, 40 * 60_000);

  step("8. after both upgrades the people, the two-factor sign-in, the channel and the app are all still there", async () => {
    // The people: the same members; the owner's token and the developer's and viewer's tokens still work; the developer still signs in with password plus code.
    const members = doc(await nd(["members", "list", ...projectArgs, "--json"])).items as { email?: string; user?: { email: string }; role: string }[];
    expect(members.map((m) => `${m.email ?? m.user?.email}:${m.role}`).sort().join(",")).toBe(membersBefore);
    expect((await nd(["apps", "list", ...projectArgs, "--json"], { token: viewerToken })).code).toBe(0);
    const first = await api("POST", "/v1/auth/sign-in", { email: email.dev, password });
    expect(first.json.code).toBe("two_factor_required");
    const again = await api("POST", "/v1/auth/sign-in/two-factor", { challenge: first.json.detail.challenge, code: nextCode(devSecret) });
    expect(again.status, again.body).toBe(200);

    // The channel and its delivery history, and a message that still arrives (the owner's switch survived too).
    const channels = doc(await nd(["notify", "channels", "list", ...projectArgs, "--json"])).items as { name: string }[];
    expect(channels.map((c) => c.name)).toEqual(["ops"]);
    expect(doc(await nd(["notify", "settings", "--json"]))).toMatchObject({ allowPrivateWebhookTargets: true });
    receiver!.posts.length = 0;
    expect((await nd(["notify", "channels", "test", "ops", ...projectArgs, "--json"])).code).toBe(0);
    await until("the test message at the receiver after the upgrades", 60, () => receiver!.posts.length > 0);

    // The app: live, answering, and its usage kept (the samples are in the database the rollback restored).
    const answer = await viaPort(stack.httpPort, appHost, "/");
    expect(answer.body).toBe(appBody);
    const deployments = doc(await nd(["deployments", "list", "sample-app", ...projectArgs, "--json"])).items as { status: string }[];
    expect(deployments.some((d) => d.status === "live")).toBe(true);
    expect(deployments.some((d) => d.status === "failed")).toBe(true);
    const usage = doc(await nd(["usage", ...appArgs, "--json"], { token: devToken })) as { points: unknown[] };
    expect(usage.points.length).toBeGreaterThan(0);
  }, 10 * 60_000);
});
