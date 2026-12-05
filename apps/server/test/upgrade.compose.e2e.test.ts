import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "./slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, until, viaPort } from "./stack.ts";

// Upgrades that change Postgres's or Caddy's definition (task 10.9): `install.sh --version` recreates Postgres (same major) and Caddy, not only the server.
//   install with the pinned images of this file's OLD set, put a row in the database and a route to a small app in Caddy, then upgrade with a compose.yml that names a newer
//   Postgres minor and a newer Caddy patch while requests run: the dry run lists what would change, the data survives, Caddy serves the app again, the gap is measured;
//   an upgrade with nothing changed touches neither; a new Caddy that cannot start is rolled back (exit 34, the old compose.yml and containers back, the data as it was);
//   a Postgres major change is refused (exit 28) before anything is touched.
// The "server" is the real image built from this checkout, re-labelled by a small Dockerfile for each version, so a step is as fast as an upgrade can be.
// Slow: CAMP_SLOW_TESTS=1 npx vitest run apps/server/test/upgrade.compose.e2e.test.ts --no-file-parallelism   (needs Docker; pulls the NEW images once)

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tmp = mkdtempSync(join(tmpdir(), "nd-upgcomp-"));
const fake = join(tmp, "src"); // the "checkout" the installer runs from and builds from: install files (the real ones), this compose.yml, a Dockerfile
const stack = newStack(fake, false);
const { names, id } = stack;
const nodeImage = "node:24.23.0-bookworm-slim";
// Pinned on purpose: these tags exist on Docker Hub. The compose.yml of the repo may move on; this test names its own.
const OLD = { postgres: "postgres:17.6-alpine", caddy: "caddy:2.11.2-alpine" };
const NEW = { postgres: "postgres:17.12-alpine", caddy: "caddy:2.11.3-alpine" };
const MAJOR = "postgres:18.7-alpine";
const [v0, v1, v2] = ["0.0.1", "0.0.2", "0.0.3"];
const base = `${id}-base`;
const echo = `${id}-echo`;
const echoHost = "echo.test";
const repoCompose = readFileSync(join(root, "install/compose.yml"), "utf8");
const composeWith = (o: { postgres: string; caddy: string; breakCaddy?: boolean }) => {
  let c = repoCompose.replace(/image: postgres:\S+/, `image: ${o.postgres}`).replace(/image: caddy:\S+/, `image: ${o.caddy}`);
  if (o.breakCaddy) c = c.replace("caddy run --config /tmp/boot.json --resume", "caddy run --config /nonexistent.json");
  return c;
};
const setCompose = (text: string) => writeFileSync(join(fake, "install/compose.yml"), text);
const setVersion = (v: string) => writeFileSync(join(fake, "package.json"), `{\n  "name": "x",\n  "version": "${v}"\n}\n`);

const onVm = (script: string) => docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "sh", "-c", script]);
const sql = (q: string) => docker(["exec", names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();
const startedAt = (c: string) => docker(["inspect", "-f", "{{.Id}} {{.State.StartedAt}}", c]).stdout.trim();
const imageOf = (c: string) => docker(["inspect", "-f", "{{.Config.Image}}", c]).stdout.trim();
const health = async () => JSON.parse((await viaPort(stack.httpPort, publicHost, "/v1/health")).body || "{}") as { status?: string; version?: string };
const shortLog = (r: { stderr: string }) => r.stderr.slice(-3000);

// camp-admin doctor, run where Docker Compose and the install directory are (the installer's own container), as it is on a server.
function adminDoctor() {
  const r = spawnSync("docker", [
    "run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${fake}:/src:ro`, "-v", `${stack.hostDir}:${stack.hostDir}`,
    "-e", `CAMP_INSTALL_DIR=${stack.hostDir}/opt`, "-e", `CAMP_SERVER_CONTAINER=${names.server}`, "nd-install-test:ubuntu24", "sh", "/src/install/camp-admin", "doctor", "--json",
  ], { encoding: "utf8" });
  const report = JSON.parse(r.stdout) as { checks: { name: string; status: string; message: string; fix: string | null }[] };
  return report.checks.find((c) => c.name === "compose")!;
}

// A loop of requests, from a container on the apps network straight to Caddy: the dashboard's name and the small app's, one after the other. It writes when each
// failed request happened, so the gap an upgrade leaves is the span between the first and the last.
const loopScript = `
const http = require("node:http"), fs = require("node:fs");
const { TARGET, HOSTS } = JSON.parse(process.env.LOOP);
const n = { ok: 0, bad: 0, bads: {} };
const fail = (host) => { n.bad++; (n.bads[host] = n.bads[host] || []).push(Date.now()); };
const one = (host) => new Promise((done) => {
  const r = http.request({ host: TARGET, port: 80, path: host === HOSTS[0] ? "/v1/health" : "/", headers: { host }, agent: false, timeout: 3000 }, (x) => {
    x.resume(); x.on("end", () => { if (x.statusCode === 200) n.ok++; else fail(host); done(); });
  });
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.on("error", () => { fail(host); done(); });
  r.end();
});
(async () => { while (!fs.existsSync("/tmp/stop")) { for (const h of HOSTS) await one(h); await new Promise((r) => setTimeout(r, 20)); } console.log(JSON.stringify(n)); })();
`;
let loops = 0;
/** ok and failed requests, and per name the span from its first failed request to its last (the dashboard's name is also down while the server itself is replaced; the app's is not). */
function startLoop(): () => Promise<{ ok: number; bad: number; appGapMs: number; dashboardGapMs: number }> {
  const out = `/tmp/loop-${++loops}.out`;
  docker(["exec", names.client, "rm", "-f", "/tmp/stop"]);
  docker(["exec", "-i", names.client, "sh", "-c", "cat > /tmp/loop.js"], loopScript);
  expect(docker(["exec", "-d", "-e", `LOOP=${JSON.stringify({ TARGET: names.caddy, HOSTS: [publicHost, echoHost] })}`, names.client, "sh", "-c", `node /tmp/loop.js > ${out} 2>&1`]).status).toBe(0);
  return async () => {
    docker(["exec", names.client, "touch", "/tmp/stop"]);
    const text = await until("the request loop to report", 60, () => docker(["exec", names.client, "cat", out]).stdout.trim());
    const n = JSON.parse(text.split("\n").at(-1)!) as { ok: number; bad: number; bads: Record<string, number[]> };
    const span = (h: string) => { const t = n.bads[h] ?? []; return t.length ? t.at(-1)! - t[0]! : 0; };
    return { ok: n.ok, bad: n.bad, appGapMs: span(echoHost), dashboardGapMs: span(publicHost) };
  };
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("upgrade: a release that changes Postgres's and Caddy's definitions", () => {
  let composeV0 = "";
  const touched = () => ({ postgres: startedAt(names.postgres), caddy: startedAt(names.caddy), server: startedAt(names.server), echo: startedAt(echo) });

  beforeAll(() => {
    mkdirSync(join(fake, "install"), { recursive: true });
    mkdirSync(join(fake, "apps/server"), { recursive: true });
    for (const f of ["install.sh", "camp-admin"]) copyFileSync(join(root, "install", f), join(fake, "install", f));
    composeV0 = composeWith(OLD);
    setCompose(composeV0);
    setVersion(v0);
    writeFileSync(join(fake, "apps/server/Dockerfile"), `FROM ${base}\nARG CAMP_VERSION\nENV CAMP_VERSION=$CAMP_VERSION\nLABEL com.nomad-deploy.version=$CAMP_VERSION\n`);
    stack.prepare();
  }, 300_000);

  afterAll(() => {
    docker(["rm", "-f", echo]);
    stack.removeStack();
    const mine = docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r.startsWith(`${id}-`));
    for (const ref of mine) docker(["rmi", "--no-prune", ref]);
    rmSync(tmp, { recursive: true, force: true });
  }, 180_000);

  step("1. install with the old Postgres and Caddy, a row in the database and a route to a small app", async () => {
    // The real server image, built once from this checkout; every version below is a re-labelled copy of it.
    const built = docker(["build", "-q", "-f", join(root, "apps/server/Dockerfile"), "-t", base, root]);
    expect(built.status, built.stderr.slice(-2000)).toBe(0);
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, shortLog(first)).toBe(0);
    expect(first.json).toMatchObject({ ok: true, version: v0 });
    expect(imageOf(names.postgres)).toBe(OLD.postgres);
    expect(imageOf(names.caddy)).toBe(OLD.caddy);

    expect(docker(["run", "-d", "--name", names.client, "--network", names.apps, nodeImage, "sleep", "7200"]).status).toBe(0);
    expect(docker(["run", "-d", "--name", echo, "--network", names.apps, nodeImage, "node", "-e", "require('http').createServer((q, r) => r.end('echo-ok')).listen(8080)"]).status).toBe(0);
    // A route to it, as the server adds one for an app: it lives in Caddy's saved config, which a new Caddy must resume.
    const route = docker(["exec", "-e", `H=${echoHost}`, "-e", `D=${echo}:8080`, names.server, "node", "-e", `
const base = process.env.CAMP_CADDY_ADMIN_URL;
fetch(base + "/config/apps/http/servers/nd/routes", { method: "POST", headers: { origin: new URL(base).origin, "content-type": "application/json" },
  body: JSON.stringify({ "@id": "test-echo", match: [{ host: [process.env.H] }], handle: [{ handler: "reverse_proxy", upstreams: [{ dial: process.env.D }] }], terminal: true }) })
  .then((r) => process.exit(r.status < 300 ? 0 : 1), () => process.exit(1));`]);
    expect(route.status, route.stderr).toBe(0);
    await until("Caddy to serve the app", 30, async () => (await viaPort(stack.httpPort, echoHost, "/")).body === "echo-ok");
    expect(sql("create table upgrade_marker (v text); insert into upgrade_marker values ('before the upgrade'); select count(*) from upgrade_marker")).toContain("1");
    expect(adminDoctor(), "nothing differs right after an install").toMatchObject({ status: "ok" });
  }, 40 * 60_000);

  step("2. a dry run lists what would change, and changes nothing; with nothing new it lists only the server", async () => {
    const before = touched();
    const same = stack.install(["--version", v1, "--dry-run"]);
    expect(same.code, shortLog(same)).toBe(0);
    expect(same.json).toMatchObject({ ok: true, dryRun: true, changed: ["server"] });

    setCompose(composeWith(NEW));
    const dry = stack.install(["--version", v1, "--dry-run"]);
    expect(dry.code, shortLog(dry)).toBe(0);
    expect(dry.json).toMatchObject({ ok: true, dryRun: true, changed: ["postgres", "server", "caddy"], upgrade: { from: v0, to: v1 } });
    const plan = (dry.json.plan as string[]).join("\n");
    expect(plan).toContain("recreate Postgres");
    expect(plan).toContain("recreate Caddy");
    expect(plan).toContain("pull every image");
    expect(dry.stderr).toContain(`it runs ${OLD.caddy}, the file says ${NEW.caddy}`);
    expect(touched(), "a dry run changes nothing").toEqual(before);
  }, 10 * 60_000);

  step("3. the upgrade recreates Postgres, the server and Caddy: the data survives, Caddy serves the app again, the gap is measured", async () => {
    const before = touched();
    const stop = startLoop();
    await sleep(2000);
    const up = stack.install(["--version", v1]);
    await sleep(2000);
    const tally = await stop();
    expect(up.code, shortLog(up)).toBe(0);
    expect(up.json).toMatchObject({ ok: true, upgraded: true, fromVersion: v0, version: v1, changed: ["postgres", "server", "caddy"], rolledBack: false });
    console.log(`[10.9] Postgres, server and Caddy recreated: ${tally.ok} requests answered, ${tally.bad} failed; the app's gap ${tally.appGapMs} ms, the dashboard's ${tally.dashboardGapMs} ms`);

    expect(imageOf(names.postgres)).toBe(NEW.postgres);
    expect(imageOf(names.caddy)).toBe(NEW.caddy);
    expect(sql("select v from upgrade_marker")).toBe("before the upgrade");
    expect((await health()).version).toBe(v1);
    expect((await viaPort(stack.httpPort, echoHost, "/")).body, "Caddy serves the app after it was recreated").toBe("echo-ok");
    expect(touched().postgres).not.toBe(before.postgres);
    expect(touched().caddy).not.toBe(before.caddy);
    expect(touched().echo, "the app's own container is left alone").toBe(before.echo);
    expect(docker(["image", "inspect", OLD.postgres]).status, "the old images stay on disk").toBe(0);
    expect(docker(["image", "inspect", OLD.caddy]).status).toBe(0);
    expect(onVm(`ls /t/${id}/opt`).stdout, "the old compose.yml is dropped once the upgrade worked").not.toContain("pre-upgrade");
    expect(adminDoctor(), "nothing differs afterwards").toMatchObject({ status: "ok" });
    expect(tally.ok).toBeGreaterThan(20);
    expect(tally.appGapMs, "the apps' gap while Caddy restarts").toBeLessThan(15_000);
  }, 30 * 60_000);

  step("4. an upgrade with nothing new in compose.yml leaves Postgres and Caddy alone", async () => {
    const before = touched();
    const up = stack.install(["--version", v1]);
    expect(up.code, shortLog(up)).toBe(0);
    expect(up.json).toMatchObject({ ok: true, changed: ["server"] });
    expect(touched().postgres).toBe(before.postgres);
    expect(touched().caddy).toBe(before.caddy);
  }, 20 * 60_000);

  step("5. a new Caddy that cannot start is rolled back: exit 34, the old compose.yml and containers, the data as it was", async () => {
    const composeNow = onVm(`cat /t/${id}/opt/compose.yml`).stdout;
    expect(composeNow).toContain(NEW.caddy);
    setCompose(composeWith({ postgres: NEW.postgres, caddy: "caddy:2.11.4-alpine", breakCaddy: true }));
    setVersion(v2);
    const before = touched();
    const stop = startLoop();
    await sleep(2000);
    const up = stack.install(["--version", v2]);
    await sleep(2000);
    const tally = await stop();
    console.log(`[10.9] Caddy failed and rolled back: ${tally.ok} requests answered, ${tally.bad} failed; the app's gap ${tally.appGapMs} ms`);
    expect(up.code, shortLog(up)).toBe(34);
    expect(up.json).toMatchObject({ ok: false, error: { code: "upgrade_rolled_back" }, upgrade: { from: v1, to: v2, rolledBack: true } });
    expect(up.stderr).toContain("last log lines of");

    expect(onVm(`cat /t/${id}/opt/compose.yml`).stdout, "the old compose.yml is back").toBe(composeNow);
    expect(imageOf(names.caddy)).toBe(NEW.caddy);
    expect(imageOf(names.postgres)).toBe(NEW.postgres);
    expect(sql("select v from upgrade_marker")).toBe("before the upgrade");
    await until("the old server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", names.server]).stdout.trim() === "healthy");
    expect((await health()).version).toBe(v1);
    expect((await viaPort(stack.httpPort, echoHost, "/")).body, "Caddy serves the app again").toBe("echo-ok");
    expect(touched().postgres, "Postgres was not part of this change").toBe(before.postgres);
    expect(touched().echo).toBe(before.echo);
    expect(adminDoctor()).toMatchObject({ status: "ok" });
  }, 30 * 60_000);

  step("6. a Postgres major change is still refused, with exit 28, before anything is touched", async () => {
    setCompose(composeWith({ postgres: MAJOR, caddy: NEW.caddy }));
    const before = touched();
    const dry = stack.install(["--version", v2, "--dry-run"]);
    expect(dry.code, shortLog(dry)).toBe(28);
    expect(dry.json).toMatchObject({ ok: false, dryRun: true, error: { code: "postgres_major" } });
    const up = stack.install(["--version", v2]);
    expect(up.code, shortLog(up)).toBe(28);
    expect(up.json).toMatchObject({ ok: false, error: { code: "postgres_major" } });
    expect(touched()).toEqual(before);
    expect(imageOf(names.postgres)).toBe(NEW.postgres);
  }, 10 * 60_000);
});
