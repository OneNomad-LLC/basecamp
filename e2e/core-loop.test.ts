import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { autoAddress } from "../apps/server/src/proxy/address.ts";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";

// The end-to-end test of the core loop (task 1.37). It follows docs/agents/INSTALL.md the way an AI agent would, on a
// throwaway server installed by the real installer, with the real `camp` command line run as a child process:
//   dry run, install, install again, owner setup (done by the test in place of the person), admin command, agent token,
//   login, project, deploy the sample app, deploy a second version while requests run, break it on purpose, follow the
//   failure's own `command` to fix it, roll back, read logs, a refused token, restart the server, clean up.
// Slow (images build, three automatic builds, several minutes), so it only runs with the one switch:
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run e2e/core-loop.test.ts
//
// Where the test stands in for a real network or a real person (everything else is the guide, literally):
//   - the server is installed under the documentation-range address 203.0.113.9, which is not routable. Requests to it,
//     and to the app addresses under it, go to Caddy's published port on this machine with that Host header. For `camp`,
//     which cannot choose a Host header, a small forwarder does the same: CAMP_SERVER is the forwarder's address.
//   - the installer's test overrides (a name prefix, ports, directories) and `--data-dir` let it run beside other work.
//   - the installer runs inside an Ubuntu container with the host's Docker socket (like apps/server/test/install.e2e.test.ts),
//     or directly on the host when CAMP_E2E_ON_HOST=1 (a Linux CI runner; NOT YET RUN: there is no runner to try it on).
//   - the person's step (open the setup link, choose a password) is done by the same POST the setup page makes.
//   - requests that must count closed connections come from a container on the apps network, not through the
//     published port, because Docker Desktop's port forwarding closes connections at random on its own.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const nodeImage = "node:24.23.0-bookworm-slim"; // the guide names this image for running `camp` in a container
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e-"));
const configDir = join(tmp, "nd-config"); // a login of its own: never the developer's
const guide = readFileSync(join(root, "docs/agents/INSTALL.md"), "utf8");
const ownerEmail = "owner@example.test";
const ownerPassword = "correct horse battery staple";
const numbers: Record<string, string | number> = {};

// ---- the command line, as a child process ----

interface Ran { code: number | null; stdout: string; stderr: string; ms: number }

function nd(args: string[], o: { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir, ...o.env } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) if (!(k in (o.env ?? {}))) delete env[k];
  return new Promise((done) => {
    const began = Date.now();
    const child = spawn(process.execPath, [join(root, "packages/cli/bin/camp.js"), ...args], { cwd: o.cwd ?? tmp, env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    const timer = setTimeout(() => child.kill(), o.timeoutMs ?? 20 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr, ms: Date.now() - began }); });
    child.stdin.end(o.input ?? "");
  });
}

// The CLI's JSON is read by field name, as an agent would; its shapes are not declared again here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; data: Json });
const lastEvent = (r: Ran, name: string) => events(r).findLast((e) => e.event === name);
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;

/** The server-only admin command: the same file the installer puts at /usr/local/bin/camp-admin, which runs `docker exec` into the server container. */
function admin(args: string[]) {
  const r = spawnSync("sh", [join(root, "install/camp-admin"), ...args], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();
const get = (host: string, path: string): Promise<Answer> => viaPort(stack.httpPort, host, path);

/** A visitor to an app's address (the URL the deploy printed), through Caddy. Retries only when no answer came at all (Docker Desktop's published port). */
async function visit(url: string): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 4; i++) {
    a = await get(new URL(url).host, "/");
    if (!a.error) return a;
    await sleep(500);
  }
  return a;
}

// ---- a request loop from a container on the apps network: counts answers while something changes underneath ----

const loopScript = `
const http = require("node:http"), fs = require("node:fs");
const { HOST, TARGET, ALLOWED } = JSON.parse(process.env.LOOP);
const n = { ok: 0, bad: 0, closed: 0, samples: [] };
const one = () => new Promise((done) => {
  const r = http.request({ host: TARGET, port: 80, path: "/", headers: { host: HOST }, agent: false, timeout: 8000 }, (x) => {
    const c = []; x.on("data", (d) => c.push(d));
    x.on("end", () => { const b = Buffer.concat(c).toString();
      if (x.statusCode === 200 && ALLOWED.includes(b)) n.ok++; else { n.bad++; if (n.samples.length < 5) n.samples.push(x.statusCode + " " + b.slice(0, 80)); }
      done(); });
  });
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.on("error", (e) => { if (e.code === "ECONNRESET" || e.message === "socket hang up") n.closed++; else { n.bad++; if (n.samples.length < 5) n.samples.push(e.code || e.message); } done(); });
  r.end();
});
(async () => { while (!fs.existsSync("/tmp/stop")) { await one(); await new Promise((r) => setTimeout(r, 20)); } console.log(JSON.stringify(n)); })();
`;

interface Tally { ok: number; bad: number; closed: number; samples: string[] }
let loops = 0;
/** Starts the loop against an app's host. `stop()` ends it and returns the counts. "closed" is a connection that ended with no answer; "bad" is anything else that is not a 200 with one of the expected bodies. */
function startLoop(host: string, allowed: string[]): () => Promise<Tally> {
  const out = `/tmp/loop-${++loops}.out`;
  docker(["exec", names.client, "rm", "-f", "/tmp/stop"]);
  docker(["exec", "-i", names.client, "sh", "-c", "cat > /tmp/loop.js"], loopScript);
  const r = docker(["exec", "-d", "-e", `LOOP=${JSON.stringify({ HOST: host, TARGET: names.caddy, ALLOWED: allowed })}`, names.client, "sh", "-c", `node /tmp/loop.js > ${out} 2>&1`]);
  expect(r.status, r.stderr).toBe(0);
  return async () => {
    docker(["exec", names.client, "touch", "/tmp/stop"]);
    const text = await until("the request loop to report", 60, () => docker(["exec", names.client, "cat", out]).stdout.trim());
    return JSON.parse(text.split("\n").at(-1)!) as Tally;
  };
}

// ---- steps run in order; the first one that fails stops the rest with a clear message ----

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("core loop: install, set up, deploy, fail safely, roll back, restart (follows docs/agents/INSTALL.md)", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appId = "";
  let setupUrl = "";
  let agentToken = "";
  const app = join(tmp, "sample-app"); // the guide's "work on a copy, not in the checkout"
  let appUrl = ""; // the address the deploy printed
  const dep = { v1: "", v2: "", v3failed: "", v3: "", rollback: "" };
  const v = (n: number) => `hello from sample-app v${n}\n`;
  const projectArgs = ["--project", "sample"];

  /** The guide's three `sed -i ... server.js` edits, read out of the guide itself (they are plain text, so a string replace is the same edit). */
  const edits = [...guide.matchAll(/sed -i 's\/([^/]+)\/([^/]+)\/' server\.js/g)].map((m) => [m[1]!, m[2]!] as const);
  const edit = (i: number) => {
    const file = join(app, "server.js");
    const src = readFileSync(file, "utf8");
    expect(src, `the guide's edit ${i + 1} finds its text`).toContain(edits[i]![0]);
    writeFileSync(file, src.replace(edits[i]![0], edits[i]![1]));
  };

  beforeAll(() => {
    expect(edits).toHaveLength(3); // v1 to v2, the port edit, v2 to v3
    stack.prepare();
  }, 300_000);

  afterAll(async () => {
    forwarder?.close();
    // CI: keep the platform's own logs before the containers go (the workflow uploads this folder when the run fails).
    const logDir = process.env.CAMP_E2E_LOG_DIR;
    if (logDir) {
      mkdirSync(logDir, { recursive: true });
      // The workflow uploads these files: cut out the setup link's token and every token secret first (D13), the ones this
      // run made by value and anything shaped like one.
      const secrets = [setupUrl.split("#token=")[1], agentToken].filter((s): s is string => !!s);
      const scrub = (text: string) =>
        secrets.reduce((t, s) => t.split(s).join("<cut>"), text).replace(/camp_[A-Za-z0-9_-]{8,}/g, "camp_<cut>").replace(/token=[A-Za-z0-9_-]{16,}/g, "token=<cut>");
      for (const n of [names.server, names.postgres, names.caddy]) {
        const l = docker(["logs", n]);
        writeFileSync(join(logDir, `${n}.log`), scrub(`${l.stdout}\n${l.stderr}`));
      }
    }
    // Only what this run made: its app's containers, images (by label) and cache volume, then the stack by its random prefix.
    // Images are removed with --no-prune: plain `docker rmi` deletes layers another build on this daemon may be using.
    if (appId) {
      const label = `label=dev.nomad-deploy.app=${appId}`;
      const containers = docker(["ps", "-aq", "--filter", label]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
    }
    docker(["rm", "-f", names.client, names.server]); // the server first, so it cannot start a build or a container while the rest goes
    if (appId) {
      const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${appId}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
      for (const ref of refs) docker(["rmi", "--no-prune", ref]);
      docker(["volume", "rm", `nomad-buildcache-${appId}`]);
    }
    stack.removeStack();
    rmSync(tmp, { recursive: true, force: true });
    console.log(`core loop numbers: ${JSON.stringify(numbers)}`);
    // The reporter hides console output of a passing run, so the numbers also go to a file (set CAMP_E2E_NUMBERS to choose where).
    writeFileSync(process.env.CAMP_E2E_NUMBERS ?? join(tmpdir(), "nd-e2e-numbers.json"), JSON.stringify(numbers, null, 2));
  }, 180_000);

  step("1. the installer: a dry run changes nothing, the install works, a second run changes nothing (guide 1.5, 2)", async () => {
    // Guide 1.5: `install.sh --dry-run --json --build-from "$CHECKOUT" --public-url "$PUBLIC_URL"`.
    const dry = stack.install(["--dry-run", "--public-url", publicUrl]);
    expect(dry.code, dry.stderr.slice(-2000)).toBe(0);
    expect(dry.json).toMatchObject({ ok: true, dryRun: true, publicUrl, setupUrl: null, setupComplete: null });
    expect((dry.json.plan as string[]).length).toBeGreaterThan(5);
    // F20: nothing was created.
    expect(docker(["ps", "-aq", "--filter", `name=${stack.id}`]).stdout.trim()).toBe("");
    expect(docker(["network", "ls", "-q", "--filter", `name=${stack.id}`]).stdout.trim()).toBe("");

    // Guide 2: the real install. F20: one command, one setup link.
    const began = Date.now();
    const first = stack.install(["--public-url", publicUrl]);
    numbers["install seconds"] = Math.round((Date.now() - began) / 1000);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    expect(first.json).toMatchObject({ ok: true, publicUrl, setupComplete: false, dataDir: `${stack.hostDir}/data` });
    expect(first.json.setupUrl).toMatch(new RegExp(`^${publicUrl}/setup#token=.+`));
    expect(first.json.changed).toEqual(["postgres", "server", "caddy"]);

    // Guide 4: the server answers through the public address, database and proxy ok.
    const health = await get(publicHost, "/v1/health");
    expect(JSON.parse(health.body), health.error).toMatchObject({ status: "ok", checks: { database: "ok", proxy: "ok" } });

    // Guide 2 and the table of "Real-server failures": a second run keeps everything and prints a new setup link (setup is not done yet).
    const second = stack.install(["--public-url", publicUrl]);
    expect(second.code, second.stderr.slice(-2000)).toBe(0);
    expect(second.json).toMatchObject({ ok: true, publicUrl, changed: [] });
    expect(second.json.setupUrl).not.toBe(first.json.setupUrl);
    setupUrl = second.json.setupUrl as string;
  }, 20 * 60_000);

  step("2. before setup the admin command says so; the person's step; then it says complete, and the installer prints no new link (guide 4, 5)", async () => {
    // Guide 4: `camp-admin status --json`, healthy right after an install.
    const before = admin(["status", "--json"]);
    expect(before.code, before.stderr).toBe(0);
    expect(JSON.parse(before.stdout)).toEqual({ ok: true, setupComplete: false, hasLiveSetupLink: true, publicBaseUrl: publicUrl, database: "reachable" });

    // Guide 5: the person opens the link and chooses the owner's email and password. The test does what the setup page does:
    // reads the token after `#` and posts it (the page sends an Origin header equal to the public address).
    const token = setupUrl.split("#token=")[1]!;
    const done = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: token, email: ownerEmail, password: ownerPassword }),
    });
    expect(done.status, done.body).toBe(201);
    const after = admin(["status", "--json"]);
    expect(JSON.parse(after.stdout)).toEqual({ ok: true, setupComplete: true, hasLiveSetupLink: false, publicBaseUrl: publicUrl, database: "reachable" });

    // The branch the earlier install test never reached: an install after setup says complete and hands out no link.
    const third = stack.install(["--public-url", publicUrl]);
    expect(third.code, third.stderr.slice(-2000)).toBe(0);
    expect(third.json).toMatchObject({ ok: true, setupComplete: true, setupUrl: null, changed: [] });
    // Guide 5: "Never call the setup API" is for the agent. A second use of the link must not work.
    const again = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: token, email: "other@example.test", password: ownerPassword }),
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
  }, 300_000);

  step("3. the agent's access: camp-admin token, camp login --token-stdin, camp whoami (guide 6.2, 6.3)", async () => {
    // Guide 6.2. F20/F10: default scopes only.
    const made = admin(["token", "create", "--name", "install-agent", "--json"]);
    expect(made.code, made.stderr).toBe(0);
    const created = JSON.parse(made.stdout) as { ok: boolean; token: { id: string; scopes: string[]; projectIds: null }; secret: string };
    expect(created.secret).toMatch(/^camp_/);
    expect(created.token).toMatchObject({ scopes: ["deploy", "logs:read", "rollback"], projectIds: null });
    agentToken = created.secret;

    // The forwarder stands in for the public address (see the top of this file). The container the agent's `camp` is a
    // child process, so CAMP_SERVER is the forwarder's address and only the saved login remembers it afterwards.
    forwarder = await startForwarder(stack.httpPort, publicHost);
    // Guide 6.3: `printf '%s' "$CAMP_TOKEN" | camp login "$CAMP_SERVER" --token-stdin --json`.
    const login = await nd(["login", forwarder.url, "--token-stdin", "--json"], { input: agentToken });
    expect(login.code, why(login)).toBe(0);
    expect(doc(login)).toMatchObject({ user: { email: ownerEmail, isOwner: true }, scopes: ["deploy", "logs:read", "rollback"] });
    expect(login.stdout + login.stderr).not.toContain(agentToken); // the token is never printed
    const who = await nd(["whoami", "--json"]);
    expect(who.code, why(who)).toBe(0);
    expect(doc(who)).toMatchObject({ authenticatedBy: "saved-login", user: { isOwner: true }, scopes: ["deploy", "logs:read", "rollback"] });

    // The client container stands in for a visitor on the apps network (see the top of this file).
    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "7200"]).status).toBe(0);
  }, 120_000);

  step("4. project, then deploy the sample app and fetch its address (guide 7; F1, F6)", async () => {
    // Guide 7: "work on a copy". The deploy runs from inside the folder, as the guide's `cd` does.
    cpSync(join(root, "e2e/fixtures/sample-app"), app, { recursive: true });

    const dryProject = await nd(["projects", "create", "Sample", "--dry-run", "--json"]);
    expect(dryProject.code, why(dryProject)).toBe(0);
    const project = await nd(["projects", "create", "Sample", "--json"]);
    expect(project.code, why(project)).toBe(0);
    expect(doc(project)).toMatchObject({ name: "Sample", slug: "sample" });

    const dry = await nd(["deploy", ...projectArgs, "--app", "sample-app", "--create", "--dry-run", "--json"], { cwd: app });
    expect(dry.code, why(dry)).toBe(0);

    // Guide 7: `camp deploy --project sample --app sample-app --create --json`, stdout kept in a file. The real automatic builder runs on the installed server.
    const run = await nd(["deploy", ...projectArgs, "--app", "sample-app", "--create", "--json"], { cwd: app });
    numbers["first deploy seconds"] = Math.round(run.ms / 1000);
    expect(run.code, why(run)).toBe(0);
    expect(events(run).at(-1)).toMatchObject({ event: "end", data: { reason: "finished", ok: true } });
    const created = lastEvent(run, "created")!.data;
    appId = created.app.id;
    dep.v1 = created.deployment.id;

    // Guide 7: the address is in the `deployed` event; the guide reads it with this sed pattern, so the test does too.
    const urlLine = run.stdout.split("\n").map((l) => /"event":"deployed".*"url":"([^"]*)"\}\}$/.exec(l)).find(Boolean);
    expect(urlLine, "the guide's pattern finds the address in the output").toBeTruthy();
    appUrl = urlLine![1]!;
    // The form in guide 3 and 7. "sample-app" has a dash, so its address carries a hash of both slugs (B1): `sample-app-sample-<8 hex>.<ip>.sslip.io`.
    expect(appUrl).toBe(`http://${autoAddress({ appSlug: "sample-app", projectSlug: "sample", serverIp: publicHost })}`);
    expect(appUrl).toMatch(/^http:\/\/sample-app-sample-[0-9a-f]{8}\.203-0-113-9\.sslip\.io$/);
    expect(readFileSync(join(app, ".camp/link.json"), "utf8")).toContain("sample-app"); // guide 7: the folder is linked, later deploys need no --app

    // F6: the address serves the app (guide 7 `curl "$APP_URL/"`).
    const answer = await visit(appUrl);
    expect(answer.status, answer.error).toBe(200);
    expect(answer.body).toBe(v(1));
    // B9: the installed server reached Caddy at its admin address and sent a request through it before it switched (the real run of that check).
    const logs = await nd(["logs", "--deployment", dep.v1, "--tail", "200", "--json"]);
    expect(logs.stdout).toContain("A request through the proxy reached this version.");
  }, 20 * 60_000);

  step("5. a second version goes live while requests run: no wrong answers, no bad gateways, closed connections counted (guide 7; F6, F8)", async () => {
    edit(0); // v1 to v2
    const stop = startLoop(new URL(appUrl).host, [v(1), v(2)]);
    await sleep(2000); // some traffic to the old version first
    const run = await nd(["deploy", "--json"], { cwd: app }); // guide 7: no --app, the folder link is used
    numbers["second deploy seconds"] = Math.round(run.ms / 1000);
    await sleep(2000);
    const tally = await stop();
    expect(run.code, why(run)).toBe(0);
    dep.v2 = lastEvent(run, "deployed")!.data.deployment.id;
    numbers["switch requests ok"] = tally.ok;
    numbers["switch closed connections (Docker Desktop figure, see Q-9)"] = tally.closed;
    numbers["switch bad answers"] = tally.bad;
    console.log(`deploy switch under load: ${tally.ok} ok, ${tally.bad} bad, ${tally.closed} closed connections, deploy took ${run.ms} ms`);

    // F8: "without downtime" means no wrong answer and no 502; Q-9 allows a rare closed new connection while Caddy reloads
    // (the same allowance as apps/server/src/deploy/deploy.job.test.ts).
    expect(tally.ok).toBeGreaterThan(30);
    expect(tally.bad, JSON.stringify(tally.samples)).toBe(0);
    expect(tally.closed).toBeLessThanOrEqual(tally.ok * 0.05);
    const now = await visit(appUrl);
    expect(now.body).toBe(v(2));
  }, 20 * 60_000);

  step("6. a broken version fails, the old one keeps serving, and the failure's own command fixes it (guide 8; F7, F13)", async () => {
    edit(1); // the port edit
    edit(2); // v2 to v3
    const run = await nd(["deploy", "--json"], { cwd: app });
    numbers["failed deploy seconds"] = Math.round(run.ms / 1000);
    expect(run.code, why(run)).toBe(7); // F7/F13: the failure exit code

    // Judged from the JSON alone, as an agent would (guide 8 "How to read it").
    const failed = lastEvent(run, "failed")!;
    expect(failed, why(run)).toBeTruthy();
    const { failure } = failed.data;
    dep.v3failed = failed.data.deployment.id;
    expect(failed.data.deployment.status).toBe("failed");
    expect(failure.step).toBe("health_check");
    expect(failure.kind).toBe("wrong_port"); // guide 8: this exact edit gives this kind
    expect(failure.nextAction).toEqual(expect.any(String));
    expect(failure.command).toEqual(expect.stringMatching(/^camp /));
    expect(failure.lastLines.join("\n")).toContain("listening on 0.0.0.0:4000");
    // F7: production did not change, and the failure says which deployment is still serving.
    expect(failed.data.servingDeploymentId).toBe(dep.v2);
    expect(failure.servingDeploymentId).toBe(dep.v2);
    expect((await visit(appUrl)).body).toBe(v(2));
    expect(sql(`select count(*) from deployment where id = '${dep.v3failed}' and status = 'failed'`)).toBe("1");
    // The failed container is removed shortly after the row says failed, not before it.
    await until("the failed container to be removed", 30, () => docker(["ps", "-aq", "--filter", `name=nd-${dep.v3failed}`]).stdout.trim() === "");

    // F13: run the command the diagnosis printed, as printed (guide 8: "run it from the app's folder"). It is a chain with `&&`.
    // The guide's own run adds `--project sample --json`; this project is the only one, so `camp` picks it (guide 7: with several it refuses).
    const parts = (failure.command as string).split("&&").map((p) => p.trim());
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      const [head, ...argv] = part.split(/\s+/);
      expect(head).toBe("camp");
      expect(part, "no quoting or shell syntax that a plain split would get wrong").toMatch(/^[\w\-./: ]+$/);
      const ran = await nd(argv, { cwd: app });
      expect(ran.code, `${part}\n${why(ran)}`).toBe(0);
    }
    // The fix worked: the app is live again, with the fix (guide 8: v3 on port 4000).
    const fixed = await visit(appUrl);
    expect(fixed.body).toBe(v(3));
    const live = await nd(["deployments", "list", "sample-app", ...projectArgs, "--json"]);
    const liveRow = doc(live).items.find((d: { status: string }) => d.status === "live");
    dep.v3 = liveRow.id;
    expect(dep.v3).not.toBe(dep.v3failed);
  }, 25 * 60_000);

  step("6b. a build that fails (not a health check): exit 7, the failing step is the build, a kind, a next action and a command, the old version still serves, and the printed command runs (guide 8; F7, F13)", async () => {
    // The `broken` fixture's build script exits 1 on purpose, with nothing to install: it fails in the build step, quickly.
    const broken = join(tmp, "broken");
    cpSync(join(root, "e2e/fixtures/broken"), broken, { recursive: true });
    const run = await nd(["deploy", broken, ...projectArgs, "--app", "sample-app", "--json"]);
    numbers["failed build seconds"] = Math.round(run.ms / 1000);
    expect(run.code, why(run)).toBe(7);

    // Judged from the JSON alone, as an agent would (guide 8 "How to read it").
    const failed = lastEvent(run, "failed");
    expect(failed, why(run)).toBeTruthy();
    const { failure } = failed!.data;
    const brokenId = failed!.data.deployment.id as string;
    expect(failed!.data.deployment.status).toBe("failed");
    expect(failure.step).toBe("build"); // not "health_check": nothing was started
    expect(failure.kind).toBe("unrecognised"); // the fixture's only output is its own message, which no matcher knows
    expect(failure.reason).toEqual(expect.any(String));
    expect(failure.lastLines.join("\n")).toContain("fixture-broken: build failed on purpose");
    expect(failure.nextAction).toEqual(expect.any(String));
    expect(failure.nextAction.length).toBeGreaterThan(10);
    expect(failure.command).toEqual(expect.stringMatching(/^camp /));
    expect(lastEvent(run, "end")!.data).toMatchObject({ reason: "failed", ok: false });
    // The deployment's own record says the same, and no later step ran.
    const record = doc(await nd(["deployments", "get", brokenId, "--json"]));
    expect(record.steps.map((s: { name: string; status: string }) => `${s.name}:${s.status}`)).toEqual(["build:failed", "start_container:skipped", "health_check:skipped", "switch_traffic:skipped"]);
    // F7: production did not change (v3 is live, from step 6), and the failure says which deployment is serving.
    expect(failed!.data.servingDeploymentId).toBe(dep.v3);
    expect(failure.servingDeploymentId).toBe(dep.v3);
    expect((await visit(appUrl)).body).toBe(v(3));
    expect(sql(`select count(*) from deployment where status = 'live'`)).toBe("1");
    expect(sql(`select count(*) from deployment where id = '${brokenId}' and image is null`)).toBe("1"); // no image was made, so nothing started

    // F13: the printed command, as printed (here: read the log of that deployment). It is a plain `camp` command.
    expect(failure.command as string).toMatch(/^[\w\-./: ]+$/);
    const [head, ...argv] = (failure.command as string).split(/\s+/);
    expect(head).toBe("camp");
    const ran = await nd(argv, { cwd: app });
    expect(ran.code, `${failure.command}\n${why(ran)}`).toBe(0);
    expect(ran.stdout).toContain("fixture-broken: build failed on purpose");
  }, 25 * 60_000);

  step("7. rollback to the previous version takes seconds and says what it rolled back to (guide 8; F10)", async () => {
    // Guide 8: look first, then do it.
    const plan = await nd(["rollback", "sample-app", ...projectArgs, "--dry-run", "--json"]);
    expect(plan.code, why(plan)).toBe(0);
    const began = Date.now();
    const rolled = await nd(["rollback", "sample-app", ...projectArgs, "--yes", "--json"]);
    expect(rolled.code, why(rolled)).toBe(0);
    // F10: from the request until the old version answers.
    const answered = await until("the old version to answer", 20, async () => ((await visit(appUrl)).body === v(2) ? Date.now() : false));
    numbers["rollback command seconds"] = +(rolled.ms / 1000).toFixed(1);
    numbers["rollback request to old version answering, seconds"] = +((answered - began) / 1000).toFixed(1);
    expect(answered - began).toBeLessThan(10_000);

    // The answer names the version it went back to: same code (ref) as the v2 deployment, and it names that deployment.
    const live = doc(rolled);
    dep.rollback = live.id;
    expect(live).toMatchObject({ status: "live", rolledBackFrom: dep.v2 });
    const list = await nd(["deployments", "list", "sample-app", ...projectArgs, "--json"]);
    const items = doc(list).items as { id: string; status: string; rolledBackFrom: string | null; ref: string }[];
    const v2Row = items.find((d) => d.id === dep.v2)!;
    expect(live.ref).toBe(v2Row.ref);
    // The list shows the rollback as one, and exactly one deployment is live: the rollback itself.
    expect(items.find((d) => d.id === dep.rollback)).toMatchObject({ status: "live", rolledBackFrom: dep.v2 });
    expect(items.filter((d) => d.status === "live").map((d) => d.id)).toEqual([dep.rollback]);
    expect(items.find((d) => d.id === dep.v3)!.status).toBe("superseded");
    // The text form (guide 8 shows it) marks the rollback.
    const text = await nd(["deployments", "list", "sample-app", ...projectArgs]);
    expect(text.stdout).toMatch(/rollback/);
    expect(text.stdout).toMatch(/live \(serving\)/);
  }, 120_000);

  step("8. logs: the failed deployment's build and start-up output, and the running app's output (guide 8; F13)", async () => {
    // Guide 8/9: `camp logs --deployment <deployment id> --tail 200`.
    const failedLogs = await nd(["logs", "--deployment", dep.v3failed, "--tail", "500", "--json"]);
    expect(failedLogs.code, why(failedLogs)).toBe(0);
    const lines = failedLogs.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event?: string; data?: { line?: string; step?: string }; line?: string });
    const text = failedLogs.stdout;
    expect(lines.length).toBeGreaterThan(10);
    expect(text).toContain("listening on 0.0.0.0:4000"); // start-up output of the app that never answered on its port
    expect(text).toMatch(/npm|railpack|build/i); // build output
    // Guide 8: "what the running app printed".
    const running = await nd(["logs", "sample-app", ...projectArgs, "--tail", "50", "--json"]);
    expect(running.code, why(running)).toBe(0);
    expect(running.stdout).toMatch(/sample-app v2 listening on 0\.0\.0\.0:\d+/);
  }, 120_000);

  step("9. a token without the needed scope is refused with exit 4 and a hint (guide 6.2, 9)", async () => {
    // Guide 6.2: the token cannot make tokens ("`camp tokens create|list|revoke` with it answers `missing_scope` with exit code 4",
    // naming `tokens:manage`, since task 1.51), and cannot delete an app (scope `delete`, which is elevated).
    const tokens = await nd(["tokens", "create", "--name", "x", "--json"]);
    expect(tokens.code, why(tokens)).toBe(4);
    expect(tokens.stdout + tokens.stderr).toMatch(/missing_scope/);
    expect(tokens.stdout + tokens.stderr).toMatch(/tokens:manage/);
    const del = await nd(["apps", "delete", "sample-app", ...projectArgs, "--yes", "--json"]);
    expect(del.code, why(del)).toBe(4);
    expect(del.stdout + del.stderr).toMatch(/delete/); // names the scope
    expect(del.stdout + del.stderr).toMatch(/hint/i);
    expect((await visit(appUrl)).body).toBe(v(2)); // and nothing was deleted
  }, 120_000);

  step("10. after the server container restarts: the app keeps answering, the dashboard returns, nothing is half-done (F28 of the loop; guide 2)", async () => {
    const stop = startLoop(new URL(appUrl).host, [v(2)]);
    await sleep(1500);
    expect(docker(["restart", names.server]).status).toBe(0);
    await until("the server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", names.server]).stdout.trim() === "healthy");
    await until("the public address to answer", 60, async () => JSON.parse((await get(publicHost, "/v1/health")).body || "{}").status === "ok");
    await sleep(1500);
    const tally = await stop();
    numbers["restart requests ok"] = tally.ok;
    numbers["restart closed connections"] = tally.closed;
    // The app is served by Caddy and its own container: the restart must not show up as a wrong answer. A rare closed connection is the Q-9 allowance.
    expect(tally.ok).toBeGreaterThan(30);
    expect(tally.bad, JSON.stringify(tally.samples)).toBe(0);
    expect(tally.closed).toBeLessThanOrEqual(tally.ok * 0.05);

    const list = await until("camp deployments list to work again", 60, async () => {
      const r = await nd(["deployments", "list", "sample-app", ...projectArgs, "--json"]);
      return r.code === 0 ? r : false;
    });
    expect(doc(list).items.filter((d: { status: string }) => d.status === "live")).toHaveLength(1);
    // Nothing is left half-done: no deployment in a working state, no job running or queued, one live deployment.
    expect(sql("select count(*) from deployment where status in ('queued','building','starting','checking')")).toBe("0");
    expect(sql("select count(*) from job where status in ('queued','running')")).toBe("0");
    expect(sql("select count(*) from deployment where status = 'live'")).toBe("1");
    expect((await visit(appUrl)).body).toBe(v(2));
    const status = admin(["status", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, setupComplete: true, database: "reachable" });
  }, 300_000);
});
