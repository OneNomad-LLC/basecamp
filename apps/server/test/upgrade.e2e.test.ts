import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "./slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort } from "./stack.ts";

// Upgrading the containerised install (task 7.5, F26): `install.sh --version`, which is what `camp-admin upgrade` runs.
//   install 0.0.0 and deploy a small app; upgrade to 0.0.1 (built from this checkout, the same code with another version) while a loop of requests
//   runs: the app never fails a request, only the server container is replaced, a backup was taken first, the old image is kept as `previous`;
//   a downgrade is refused; then upgrade to 0.0.2, pulled from a registry, an image that changes the database and then dies at start: the install
//   rolls back (the database as it was, the old server running again, the new server's log in the answer) and the app still never fails a request.
// Slow (the server image builds, the installer runs, an app builds): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism apps/server/test/upgrade.e2e.test.ts
// Needs Docker. The installer runs in an Ubuntu container with the host's Docker socket, as in e2e/core-loop.test.ts.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const stack = newStack(root, false);
// The versions the steps use: the checkout's own (what an install built from it reports), then the next two patch numbers. The names and comments
// below say 0.0.0, 0.0.1 and 0.0.2 for these, as they did when the checkout was at 0.0.0.
// The checkout's version may be a pre-release (0.1.0-beta.1): the next two are the patch numbers after its three numbers, which sort above it.
const v0 = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const [major, minor, patch] = v0.split("-")[0]!.split(".").map(Number) as [number, number, number];
const v1 = `${major}.${minor}.${patch + 1}`, v2 = `${major}.${minor}.${patch + 2}`;
const { names, id } = stack;
const nodeImage = "node:24.23.0-bookworm-slim";
const tmp = mkdtempSync(join(tmpdir(), "nd-upgrade-"));
const configDir = join(tmp, "nd-config");
const registryPort = 30000 + Math.floor(Math.random() * 10000);
const registryName = `${id}-registry`;
const image = (v: string) => `${id}-server:${v}`; // what the installer names an image: <install name>-server:<version>
const onVm = (script: string) => docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "sh", "-c", script]);

function nd(args: string[], o: { cwd?: string; input?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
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
const why = (r: { code: number | null; stdout: string; stderr: string }) => `exit ${r.code}\n${r.stdout.slice(-1500)}\n${r.stderr.slice(-1500)}`;
const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();
const health = async () => JSON.parse((await viaPort(stack.httpPort, publicHost, "/v1/health")).body || "{}") as { status?: string; version?: string };
const startedAt = (container: string) => docker(["inspect", "-f", "{{.Id}} {{.State.StartedAt}}", container]).stdout.trim();

// A loop of requests to the app from a container on the apps network (Docker Desktop's published port closes connections at random, so it is not used for counting).
const loopScript = `
const http = require("node:http"), fs = require("node:fs");
const { HOST, TARGET, BODY } = JSON.parse(process.env.LOOP);
const n = { ok: 0, bad: 0, closed: 0, samples: [] };
const one = () => new Promise((done) => {
  const r = http.request({ host: TARGET, port: 80, path: "/", headers: { host: HOST }, agent: false, timeout: 8000 }, (x) => {
    const c = []; x.on("data", (d) => c.push(d));
    x.on("end", () => { const b = Buffer.concat(c).toString(); if (x.statusCode === 200 && b === BODY) n.ok++; else { n.bad++; n.firstBad = n.firstBad || Date.now(); n.lastBad = Date.now(); if (n.samples.length < 5) n.samples.push(x.statusCode + " " + b.slice(0, 80)); } done(); });
  });
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.on("error", (e) => { if (e.code === "ECONNRESET" || e.message === "socket hang up") n.closed++; else { n.bad++; if (n.samples.length < 5) n.samples.push(e.code || e.message); } done(); });
  r.end();
});
(async () => { while (!fs.existsSync("/tmp/stop")) { await one(); await new Promise((r) => setTimeout(r, 20)); } console.log(JSON.stringify(n)); })();
`;
let loops = 0;
function startLoop(host: string, body: string): () => Promise<{ ok: number; bad: number; closed: number; samples: string[] }> {
  const out = `/tmp/loop-${++loops}.out`;
  docker(["exec", names.client, "rm", "-f", "/tmp/stop"]);
  docker(["exec", "-i", names.client, "sh", "-c", "cat > /tmp/loop.js"], loopScript);
  expect(docker(["exec", "-d", "-e", `LOOP=${JSON.stringify({ HOST: host, TARGET: names.caddy, BODY: body })}`, names.client, "sh", "-c", `node /tmp/loop.js > ${out} 2>&1`]).status).toBe(0);
  return async () => {
    docker(["exec", names.client, "touch", "/tmp/stop"]);
    const text = await until("the request loop to report", 60, () => docker(["exec", names.client, "cat", out]).stdout.trim());
    return JSON.parse(text.split("\n").at(-1)!) as { ok: number; bad: number; closed: number; samples: string[] };
  };
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("upgrade: a new version while an app answers, a refused downgrade, a broken version rolled back", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let appId = "";
  let appHost = "";
  let appContainer = "";
  const appBody = "fixture dockerfile\n"; // e2e/fixtures/dockerfile-app
  let projectsBefore = "";
  let migrationsBefore = "";

  beforeAll(() => { stack.prepare(); }, 300_000);

  afterAll(async () => {
    forwarder?.close();
    if (appId) {
      const containers = docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
    }
    docker(["rm", "-f", names.client, names.server, registryName]);
    if (appId) {
      const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${appId}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
      for (const ref of refs) docker(["rmi", "--no-prune", ref]);
    }
    stack.removeStack();
    // Only the images this run named (its install's own prefix, and the pushed copy); never `nomad-server:*`, which other work on this Docker uses.
    const mine = docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r.startsWith(`${id}-server:`) || r.startsWith(`localhost:${registryPort}/`));
    for (const ref of mine) docker(["rmi", "--no-prune", ref]);
    rmSync(tmp, { recursive: true, force: true });
  }, 180_000);

  step("1. install 0.0.0, set it up, deploy a small app, and see it answer", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    expect(first.json).toMatchObject({ ok: true, version: v0 });
    expect(docker(["image", "inspect", image(v0)]).status, "the built image also carries the version as a tag").toBe(0);
    const token = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: token, email: "owner@example.test", password: "correct horse battery staple" }),
    });
    expect(done.status, done.body).toBe(201);
    const made = spawnSync("sh", [join(root, "install/camp-admin"), "token", "create", "--name", "upgrade-agent", "--json"], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
    expect(made.status, made.stderr).toBe(0);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    const login = await nd(["login", forwarder.url, "--token-stdin", "--json"], { input: (JSON.parse(made.stdout) as { secret: string }).secret });
    expect(login.code, why(login)).toBe(0);
    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "7200"]).status).toBe(0);

    expect((await nd(["projects", "create", "Upg", "--json"])).code).toBe(0);
    const app = join(tmp, "app");
    cpSync(join(root, "e2e/fixtures/dockerfile-app"), app, { recursive: true });
    const run = await nd(["deploy", "--project", "upg", "--app", "web", "--create", "--json"], { cwd: app });
    expect(run.code, why(run)).toBe(0);
    const events = run.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; data: Record<string, any> }); // eslint-disable-line @typescript-eslint/no-explicit-any
    appId = events.find((e) => e.event === "created")!.data.app.id as string;
    appHost = new URL(events.findLast((e) => e.event === "deployed")!.data.url as string).host;
    const answer = await viaPort(stack.httpPort, appHost, "/");
    expect(answer.status, answer.error).toBe(200);
    expect(answer.body).toBe(appBody);
    appContainer = docker(["ps", "-q", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.trim().split("\n")[0]!;
    expect(appContainer).not.toBe("");
    projectsBefore = sql("select string_agg(name, ',' order by name) from project");
    migrationsBefore = sql("select count(*) from drizzle.__drizzle_migrations");
  }, 30 * 60_000);

  step("2. upgrade to 0.0.1 while requests run: no failed request, only the server is replaced, a backup came first, the old image is kept", async () => {
    const before = { postgres: startedAt(names.postgres), caddy: startedAt(names.caddy), server: startedAt(names.server), app: startedAt(appContainer) };
    const oldImageId = docker(["inspect", "-f", "{{.Image}}", names.server]).stdout.trim();
    const dry = stack.install(["--version", v1, "--dry-run"]);
    expect(dry.code, dry.stderr.slice(-2000)).toBe(0);
    expect(dry.json).toMatchObject({ ok: true, dryRun: true, upgrade: { from: v0, to: v1, mode: "build" } });
    expect(startedAt(names.server), "a dry run changes nothing").toBe(before.server);

    const stop = startLoop(appHost, appBody);
    await sleep(2000);
    const up = stack.install(["--version", v1]);
    await sleep(2000);
    const tally = await stop();
    expect(up.code, up.stderr.slice(-3000)).toBe(0);
    expect(up.json).toMatchObject({ ok: true, upgraded: true, fromVersion: v0, version: v1, image: image(v1), previousImage: `${id}-server:previous`, changed: ["server"], rolledBack: false });
    expect(tally.bad, JSON.stringify(tally)).toBe(0);
    expect(tally.closed, JSON.stringify(tally)).toBe(0);
    expect(tally.ok).toBeGreaterThan(20);

    expect((await health()).version).toBe(v1);
    expect(startedAt(names.postgres)).toBe(before.postgres);
    expect(startedAt(names.caddy)).toBe(before.caddy);
    expect(startedAt(appContainer)).toBe(before.app);
    expect(startedAt(names.server)).not.toBe(before.server);
    expect(docker(["inspect", "-f", "{{.Id}}", `${id}-server:previous`]).stdout.trim()).toBe(oldImageId);
    expect(onVm(`grep '^CAMP_IMAGE=' /t/${id}/opt/.env`).stdout.trim()).toBe(`CAMP_IMAGE=${image(v1)}`);
    // The backup is the server's own platform backup (the file a restore reads), saved before the switch.
    const backup = up.json.backup as string;
    expect(backup).toMatch(new RegExp(`^${stack.hostDir}/data/data/backups/platform/bak_.+\\.dump$`));
    expect(onVm(`test -s ${backup.replace("/tmp/", "/t/")} && echo yes`).stdout.trim()).toBe("yes");
    expect(onVm(`ls /t/${id}/opt/install.sh`).stdout.trim(), "the installer keeps a copy for camp-admin upgrade").toBe(`/t/${id}/opt/install.sh`);
    expect(sql(`select status from backup where kind = 'platform' and id = '${/(bak_[^/]+)\.dump$/.exec(backup)![1]}'`)).toBe("succeeded");
  }, 30 * 60_000);

  step("3. a downgrade is refused with exit 33 and changes nothing; the doctor reports on the upgraded server", async () => {
    const before = startedAt(names.server);
    const down = stack.install(["--version", v0]);
    expect(down.code, down.stderr.slice(-1500)).toBe(33);
    expect(down.json).toMatchObject({ ok: false, error: { code: "downgrade" } });
    expect(startedAt(names.server)).toBe(before);
    expect((await health()).version).toBe(v1);

    const r = spawnSync("sh", [join(root, "install/camp-admin"), "doctor", "--json"], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
    const report = JSON.parse(r.stdout) as { ok: boolean; version: string; checks: { name: string; status: string; message: string }[] };
    expect(r.status).toBe(report.ok ? 0 : 6);
    expect(report.version).toBe(v1);
    const by = Object.fromEntries(report.checks.map((c) => [c.name, c]));
    for (const name of ["docker", "builder_image", "migrations", "version", "backup", "certificates"]) expect(by[name], `${name}: ${by[name]?.message}`).toMatchObject({ status: "ok" });
    // The same report through the API and the command line.
    const viaCli = await nd(["server", "doctor", "--json"]);
    expect([0, 7], why(viaCli)).toContain(viaCli.code);
    expect(JSON.parse(viaCli.stdout).version).toBe(v1);
  }, 10 * 60_000);

  step("4. a published image that changes the database and dies at start: rolled back, exit 34, the app never fails a request", async () => {
    // The broken release: the 0.0.1 image with a different start command. It changes the database, then exits, as a failed migration would.
    const ctx = join(tmp, "broken");
    mkdirSync(ctx);
    writeFileSync(join(ctx, "crash.mjs"), [
      `import pg from "pg";`,
      `const c = new pg.Client({ connectionString: process.env.CAMP_DATABASE_URL });`,
      `await c.connect();`,
      `await c.query("create table if not exists upgrade_marker (id int)");`,
      `await c.query("update project set name = name || ' (changed by the broken version)' where name not like '%(changed%'");`,
      `console.error("the new version crashed on purpose after changing the database");`,
      `process.exit(1);`,
    ].join("\n"));
    writeFileSync(join(ctx, "Dockerfile"), `FROM ${image(v1)}\nENV CAMP_VERSION=${v2}\nLABEL com.nomad-deploy.version=${v2}\nCOPY crash.mjs ./crash.mjs\nCMD ["node", "crash.mjs"]\n`);
    expect(docker(["build", "-q", "-t", image(v2), ctx]).status).toBe(0);
    // Served by a registry, so the upgrade takes the path of a published image (`--image`, a pull) with a version that exists only here.
    expect(docker(["run", "-d", "--name", registryName, "-p", `127.0.0.1:${registryPort}:5000`, "registry:2"]).status).toBe(0);
    await until("the registry", 60, async () => (await fetch(`http://127.0.0.1:${registryPort}/v2/`).catch(() => null))?.ok);
    const remote = `localhost:${registryPort}/basecamp-server:${v2}`;
    expect(docker(["tag", image(v2), remote]).status).toBe(0);
    const pushed = docker(["push", remote]);
    expect(pushed.status, pushed.stderr).toBe(0);
    docker(["rmi", "--no-prune", remote]);

    const before = { postgres: startedAt(names.postgres), caddy: startedAt(names.caddy), app: startedAt(appContainer), server: docker(["inspect", "-f", "{{.Image}}", names.server]).stdout.trim() };
    const stop = startLoop(appHost, appBody);
    await sleep(2000);
    const up = stack.install(["--version", v2, "--image", remote], {}, { noBuild: true });
    await sleep(2000);
    const tally = await stop();
    expect(up.code, up.stderr.slice(-3000)).toBe(34);
    expect(up.json).toMatchObject({ ok: false, error: { code: "upgrade_rolled_back" }, upgrade: { from: v1, to: v2, rolledBack: true } });
    expect((up.json.upgrade as { serverLog: string }).serverLog).toContain("crashed on purpose");
    expect(up.stderr).toContain("last log lines");
    const diag = () => {
      const routes = docker(["exec", names.server, "node", "-e", `fetch(process.env.CAMP_CADDY_ADMIN_URL + "/config/apps/http/servers/nd/routes", { headers: { origin: new URL(process.env.CAMP_CADDY_ADMIN_URL).origin } }).then((r) => r.json()).then((j) => console.log(JSON.stringify(j.map((r) => r["@id"]))))`]).stdout.trim();
      const logs = docker(["logs", "--tail", "30", names.server]);
      const bk = (up.json.upgrade as { backup: string }).backup.replace("/tmp/", "/t/");
      const dump = docker(["run", "--rm", "-v", "/tmp:/t", "postgres:17.6-alpine", "sh", "-c", `ls -la ${bk}; pg_restore --no-owner -f - ${bk} | grep -A3 -E '^COPY public.(deployment|project|app) '`]);
      return `${JSON.stringify(tally)}\nbackup ${bk}: ${dump.stdout.slice(0, 1500)} ${dump.stderr.slice(0, 300)}\ndeployments: ${sql("select string_agg(status, ',') from deployment")}\nroutes: ${routes}\ncaddy log: ${(() => { const c = docker(["logs", "--since", "3m", names.caddy]); return (c.stdout + c.stderr).split("\n").filter((l) => !/health|tls|cert/.test(l)).slice(-25).join("\n"); })()}\nnow: ${Date.now()}\nserver log: ${(logs.stdout + logs.stderr).slice(-2500)}`;
    };
    expect(tally.bad, diag()).toBe(0);
    expect(tally.closed, JSON.stringify(tally)).toBe(0);
    expect(tally.ok).toBeGreaterThan(20);

    // The old server answers again, on its old image, and the database is as it was before the broken version touched it.
    await until("the old server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", names.server]).stdout.trim() === "healthy");
    expect((await health()).version).toBe(v1);
    expect(docker(["inspect", "-f", "{{.Image}}", names.server]).stdout.trim()).toBe(before.server);
    expect(onVm(`grep '^CAMP_IMAGE=' /t/${id}/opt/.env`).stdout.trim()).toBe(`CAMP_IMAGE=${image(v1)}`);
    expect(sql("select to_regclass('public.upgrade_marker') is null")).toBe("t");
    expect(sql("select string_agg(name, ',' order by name) from project")).toBe(projectsBefore);
    expect(sql("select count(*) from drizzle.__drizzle_migrations")).toBe(migrationsBefore);
    expect(startedAt(names.postgres)).toBe(before.postgres);
    expect(startedAt(names.caddy)).toBe(before.caddy);
    expect(startedAt(appContainer)).toBe(before.app);
    const answer = await viaPort(stack.httpPort, appHost, "/");
    expect(answer.status, answer.error).toBe(200);
    // And the server signs the owner in, so the restored database is the one it uses.
    const signIn = await viaPort(stack.httpPort, publicHost, "/v1/auth/sign-in", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ email: "owner@example.test", password: "correct horse battery staple" }),
    });
    expect(signIn.status, signIn.body).toBe(200);
  }, 30 * 60_000);
});
