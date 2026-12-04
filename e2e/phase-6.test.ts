import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, startForwarder, sleep, until, viaPort, type Answer, type Stack } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 6 (task 6.8, F19): a documented restore brings a new server back to the backed-up state.
// It follows docs/agents/INSTALL.md section 7.7, 7.8 and 12 on two real installs made by the real installer, with the real `camp` and `camp-admin`:
//   install A, the owner's setup, an agent token; a project with a Postgres database, a Redis (Valkey) service and a bucket; an app
//   (e2e/fixtures/data-app) attached to all three that stores a value in each and reads it back; a backup of everything; the key exported,
//   the backup folder copied out. Then A is removed, as a dead server is. Install B is a fresh one, not set up; `camp-admin restore` brings it back:
//   the app is built again and answers with the row and the object of A, Redis is empty (Valkey is not dumped: the report says so),
//   the project, services and bucket exist, A's owner signs in, A's agent token works, and the restored app can write again.
// Slow (two installs, three builds), so it runs only with the one switch:
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-6.test.ts
//
// Where the test stands in for a real network, a real person or a second machine:
//   - the same stand-ins as core-loop.test.ts (documentation-range address, a forwarder for `camp`, the owner's setup done by the page's POST).
//   - the two installs share one Docker daemon, and a server's storage (Garage) and databases have fixed names on it (`nd-garage`, `nd-svc-<id>`),
//     so A is removed completely before B is installed (as if A had died): they cannot run side by side here. The test refuses to start if an
//     `nd-garage` already exists (someone else's storage), and removes only what it made.
//   - the copy from A to B is `docker cp` of the backup folder and the key file, in place of the guide's `rsync` and `scp`.
//   - the app's bucket address (`s3.203-0-113-9.sslip.io`) cannot be reached from a container (the address is not routable), so the fixture
//     is given `E2E_S3_VIA=caddy:80` (the compose service name, the same on both installs) and connects to Caddy by name with the endpoint's name as the Host header (what DNS does on a real server).
// What it does not do: restore from the off-server copy (apps/server/test/restore.e2e.test.ts does, against a real S3), an app deployed from GitHub,
// DNS or certificates (the address is the same on B), and two machines.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const A = newStack(root, onHost);
const B = newStack(root, onHost);
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e6-"));
const configDir = join(tmp, "nd-config"); // a login of its own: never the developer's
const ownerEmail = "owner@example.test";
const ownerPassword = "correct horse battery staple";
const run = Math.random().toString(36).slice(2, 10);
const value = `kept-${run}`;
const later = `later-${run}`;
const garage = ["nd-garage", "nomad-garage-meta", "nomad-garage-data"];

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
    const timer = setTimeout(() => child.kill(), 25 * 60_000);
    child.on("close", (code) => { clearTimeout(timer); done({ code, stdout, stderr }); });
    child.stdin.end(o.input ?? "");
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; data: Json });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;

/** The server-only admin command of a stack: the same file the installer puts at /usr/local/bin/camp-admin, which runs `docker exec` into that stack's server container. */
function admin(stack: Stack, args: string[], input?: string) {
  const r = spawnSync("sh", [join(root, "install/camp-admin"), ...args], { encoding: "utf8", input, env: { ...process.env, MSYS_NO_PATHCONV: "1", CAMP_SERVER_CONTAINER: stack.names.server } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A visitor to an app's address on one stack, through Caddy. Retries when no answer came at all (Docker Desktop's published port) or the proxy had no live upstream yet. */
async function visit(stack: Stack, host: string, path: string): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 10; i++) {
    a = await viaPort(stack.httpPort, host, path);
    if (!a.error && (a.status ?? 0) < 502) return a;
    await sleep(500);
  }
  return a;
}
/** A POST to the server's own address, asked again when no answer came at all (Docker Desktop's published port drops a connection now and then). */
async function post(stack: Stack, path: string, o: { headers: Record<string, string>; body: string }): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 5; i++) {
    a = await viaPort(stack.httpPort, publicHost, path, { method: "POST", ...o });
    if (!a.error) return a;
    await sleep(1000);
  }
  return a;
}
const readApp = async (stack: Stack, host: string) => {
  const a = await visit(stack, host, "/read");
  try { return JSON.parse(a.body) as { postgres: string | null; redis: string | null; bucket: string | null }; } catch { return undefined; }
};

/**
 * Waits until every kind has a succeeded backup that started with the run `started`. It reads the list, not each backup by id: the buckets and sources are one copy each,
 * so when the server's own daily catch-up backup of the same kind finishes beside a manual one, the manual one's row is removed and its id answers not found.
 */
async function backupsDone(kinds: string[], started: { startedAt: string }[], as?: { token: string; server: string }) {
  const since = Math.min(...started.map((b) => Date.parse(b.startedAt)));
  return until(`the backups of ${kinds.join(", ")}`, 300, async () => {
    const r = await nd(["backups", "list", "--json"], as);
    if (r.code !== 0) return false; // a slow answer: ask again
    const items = (doc(r).items as { kind: string; status: string; startedAt: string; error: string | null }[]).filter((b) => Date.parse(b.startedAt) >= since);
    const failed = items.find((b) => b.status === "failed");
    if (failed) throw new Error(`a ${failed.kind} backup failed: ${failed.error}`);
    return kinds.every((k) => items.some((b) => b.kind === k && b.status === "succeeded")) && items;
  });
}

// ---- what the test made, for cleaning up: nothing else is touched ----

const appIds = new Set<string>();
const serviceIds = new Set<string>();
let touchedGarage = false;

/** A volume goes only when no container uses it, and a container being removed still does for a moment: try for up to 30 seconds. */
function removeVolume(name: string) {
  for (let i = 0; i < 60; i++) {
    const r = docker(["volume", "rm", name]);
    if (r.status === 0 || /no such volume/i.test(r.stderr)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}

/** Removes one stack and what its server made on the daemon (the app containers, images and cache, the databases, the storage). Safe to run twice and with nothing there. */
function destroy(stack: Stack) {
  docker(["rm", "-f", stack.names.server]); // the server first, so it cannot start a build or a container while the rest goes
  const nets = [stack.names.apps, `${stack.id}-build`];
  const onNets = nets.flatMap((n) => docker(["ps", "-aq", "--filter", `network=${n}`]).stdout.split(/\s+/).filter(Boolean));
  const byApp = [...appIds].flatMap((id) => docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${id}`]).stdout.split(/\s+/).filter(Boolean));
  const all = [...new Set([...onNets, ...byApp])];
  if (all.length) docker(["rm", "-f", ...all]);
  for (const id of serviceIds) docker(["rm", "-f", `nd-svc-${id}`]);
  if (touchedGarage) docker(["rm", "-f", garage[0]!]);
  for (const id of appIds) {
    const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${id}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
    for (const ref of refs) docker(["rmi", "--no-prune", ref]);
    docker(["volume", "rm", `nomad-buildcache-${id}`]);
  }
  for (const id of serviceIds) { docker(["network", "rm", `nomad-svcnet-${id}`]); removeVolume(`nomad-svc-${id}`); }
  if (touchedGarage) for (const v of garage.slice(1)) removeVolume(v);
  stack.removeStack();
}
const destroyAll = () => { destroy(A); destroy(B); };

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 6: a second, fresh install restored from the first one's backup answers with the same data (follows docs/agents/INSTALL.md 7.7, 7.8, 12)", () => {
  let forwarderA: { url: string; close: () => void } | undefined;
  let forwarderB: { url: string; close: () => void } | undefined;
  let agentToken = "";
  let appHost = "";
  const app = join(tmp, "data-app");
  const copied = join(tmp, "copied-from-a"); // what the guide's rsync and scp bring to the new server
  const projectArgs = ["--project", "data"];
  const appArgs = ["--project", "data", "--app", "data-app"];
  const exportedKey = "/var/lib/nomad/exported-key.txt"; // inside A's server container

  const interrupted = () => { destroyAll(); };
  beforeAll(() => {
    // The storage has one fixed name per Docker daemon: another install or test using it would be removed by this one. Stop instead.
    for (const what of [["container", "inspect", garage[0]!], ["volume", "inspect", garage[1]!], ["volume", "inspect", garage[2]!]]) {
      if (docker(what).status === 0) throw new Error(`"${what[2]}" exists on this Docker daemon: another server's storage. This test installs its own and would remove it; remove it yourself or run elsewhere.`);
    }
    A.prepare();
    B.prepare();
    process.once("exit", interrupted);
    process.once("SIGINT", () => { interrupted(); process.exit(130); });
    process.once("SIGTERM", () => { interrupted(); process.exit(143); });
  }, 600_000);

  afterAll(async () => {
    forwarderA?.close();
    forwarderB?.close();
    if (!process.env.CAMP_E2E_KEEP) destroyAll(); // CAMP_E2E_KEEP=1 leaves both installs for a look at what failed: remove them yourself
    process.removeListener("exit", interrupted);
    if (!process.env.CAMP_E2E_KEEP) rmSync(tmp, { recursive: true, force: true });
  }, 600_000);

  step("1. install A, the owner's setup, the agent's token and login (guide 2, 5, 6)", async () => {
    const first = A.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await post(A, "/v1/auth/setup", {
      headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: setup, email: ownerEmail, password: ownerPassword }),
    });
    expect(done.status, done.body).toBe(201);
    const made = admin(A, ["token", "create", "--name", "install-agent", "--json"]);
    expect(made.code, made.stderr).toBe(0);
    agentToken = (JSON.parse(made.stdout) as { secret: string }).secret;
    forwarderA = await startForwarder(A.httpPort, publicHost);
    const login = await nd(["login", forwarderA.url, "--token-stdin", "--json"], { input: agentToken });
    expect(login.code, why(login)).toBe(0);
  }, 25 * 60_000);

  step("2. a project with a Postgres database, a Redis and a bucket, and an app attached to all three (guide 7.7, 7.8)", async () => {
    touchedGarage = true; // the first bucket starts the storage: from here the cleanup removes it
    expect((await nd(["projects", "create", "Data", "--json"])).code).toBe(0);
    // Stores belong to the account (task 8.3): they are created without a project, and a project lists only the stores connected to its apps.
    for (const args of [["db", "create", "main"], ["db", "create", "cache", "--kind", "redis"], ["buckets", "create", "files"]]) {
      const r = await nd([...args, "--json"]);
      expect(r.code, why(r)).toBe(0);
    }
    for (const id of ((doc(await nd(["db", "list", "--json"])).items ?? []) as { id: string }[]).map((s) => s.id)) serviceIds.add(id);
    await until("the databases and the bucket to run", 600, async () => {
      const dbs = doc(await nd(["db", "list", "--json"])).items as { slug: string; status: string; statusReason?: string }[];
      const buckets = doc(await nd(["buckets", "list", "--json"])).items as { name: string; status: string; statusReason?: string }[];
      for (const x of [...dbs, ...buckets]) if (x.status === "failed") throw new Error(`failed: ${JSON.stringify(x)}`);
      return dbs.length === 2 && buckets.length === 1 && [...dbs, ...buckets].every((x) => x.status === "running");
    });

    expect((await nd(["apps", "create", "data-app", ...projectArgs, "--json"])).code).toBe(0);
    for (const args of [["db", "attach", "main"], ["db", "attach", "cache"], ["buckets", "attach", "files"]]) {
      const r = await nd([...args, "--app", "data-app", ...projectArgs, "--json"]);
      expect(r.code, why(r)).toBe(0);
    }
    const via = await nd(["env", "set", "E2E_S3_VIA", "--json", ...appArgs], { input: "caddy:80" });
    expect(via.code, why(via)).toBe(0);

    // The app answers 404 on `/`: its health check is the path it has (guide 8, health_path_not_found).
    const health = await nd(["apps", "set", "data-app", "--health-path", "/health", ...projectArgs, "--json"]);
    expect(health.code, why(health)).toBe(0);
    cpSync(join(root, "e2e/fixtures/data-app"), app, { recursive: true });
    const deploy = await nd(["deploy", app, ...appArgs, "--json"]);
    const created = events(deploy).find((e) => e.event === "created");
    if (created) appIds.add(created.data.app.id as string); // before the check, so a failed deploy is cleaned up too
    expect(deploy.code, why(deploy)).toBe(0);
    appHost = new URL(events(deploy).findLast((e) => e.event === "deployed")!.data.url as string).host;

    // The app stores a value in all three and reads it back.
    const wrote = await visit(A, appHost, `/write?v=${value}`);
    expect(wrote.status, wrote.body).toBe(200);
    expect(await readApp(A, appHost)).toEqual({ postgres: value, redis: value, bucket: value });
  }, 40 * 60_000);

  step("3. a backup of everything, the key exported, the backup folder copied out (guide 12.1, 12.2, 12.5)", async () => {
    const started = await nd(["backups", "run", "--json"]);
    expect(started.code, why(started)).toBe(0);
    const items = doc(started).items as { id: string; kind: string }[];
    expect(items.map((b) => b.kind).sort()).toEqual(["buckets", "platform", "service", "sources"]);
    await backupsDone(["buckets", "platform", "service", "sources"], doc(started).items);

    // `camp-admin key export --out <path>` writes the key inside the server container (mode 600, never over a file); it is copied out, as the guide says to keep it off the server.
    const exported = admin(A, ["key", "export", "--out", exportedKey]);
    expect(exported.code, exported.stderr).toBe(0);
    mkdirSync(copied, { recursive: true });
    const key = docker(["cp", `${A.names.server}:${exportedKey}`, join(copied, "old-key.txt")]);
    expect(key.status, key.stderr).toBe(0);
    const set = docker(["cp", `${A.names.server}:/var/lib/nomad/backups`, join(copied, "restore-from")]);
    expect(set.status, set.stderr).toBe(0);
    expect(readdirSync(join(copied, "restore-from")).sort()).toEqual(["buckets", "platform", "service", "sources"]);

    // A is gone, as the guide's "the old server is gone".
    forwarderA?.close();
    forwarderA = undefined;
    destroy(A);
    await until("A and its storage to be gone", 90, () => docker(["inspect", A.names.server]).status !== 0 && docker(["inspect", garage[0]!]).status !== 0);
  }, 20 * 60_000);

  step("4. install B, not set up, and restore it from the copied folder and the key (guide 12.5)", async () => {
    const first = B.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    // Not opened and nothing created on it: the restore refuses a server that is set up.

    // The guide's rsync and scp: into the new server's data and secrets folders (seen by the server container as /var/lib/nomad and /secrets).
    const data = docker(["cp", join(copied, "restore-from"), `${B.names.server}:/var/lib/nomad/restore-from`]);
    expect(data.status, data.stderr).toBe(0);
    const key = docker(["cp", join(copied, "old-key.txt"), `${B.names.server}:/secrets/old-key.txt`]);
    expect(key.status, key.stderr).toBe(0);

    const restored = admin(B, ["restore", "--from", "/var/lib/nomad/restore-from", "--key-file", "/secrets/old-key.txt"]);
    expect(restored.code, `${restored.stdout.slice(-3000)}\n${restored.stderr.slice(-3000)}`).toBe(0);
    // The report names what a person must do: the Redis service is running but empty.
    expect(restored.stdout).toContain("Needs a person:");
    expect(restored.stdout).toMatch(/- cache \(redis\) is running but empty/); // stores belong to the account (8.3): named without a project
    expect(restored.stderr).toContain("restarting the server");

    await until("B's server to answer after the restart", 180, async () => (await viaPort(B.httpPort, publicHost, "/v1/health")).status === 200);
    forwarderB = await startForwarder(B.httpPort, publicHost);
  }, 30 * 60_000);

  step("5. B builds the app again and it answers with A's row and object, Redis empty; A's owner signs in; the project, services and bucket are there", async () => {
    // The restore queued a build of the app; the server's worker does it in the background.
    const back = await until("the restored app to answer /read on B", 20 * 60, async () => {
      const r = await readApp(B, appHost);
      return r?.postgres === value && r;
    });
    expect(back).toEqual({ postgres: value, redis: null, bucket: value }); // Valkey is not dumped: empty, not restored

    // The user table came back: A's owner signs in on B with A's credentials, and the setup is not offered again.
    const signIn = await post(B, "/v1/auth/sign-in", { headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ email: ownerEmail, password: ownerPassword }) });
    expect(signIn.status, signIn.body).toBe(200);

    // A's agent token is a row of the platform's database: it works on B. The project, services, bucket and app are the ones of A.
    const as = { token: agentToken, server: forwarderB!.url };
    const projects = doc(await nd(["projects", "list", "--json"], as)).items as { slug: string }[];
    expect(projects.map((p) => p.slug)).toContain("data");
    const dbs = doc(await nd(["db", "list", ...projectArgs, "--json"], as)).items as { slug: string; kind: string; status: string }[];
    expect(dbs.map((d) => `${d.slug}:${d.kind}:${d.status}`).sort()).toEqual(["cache:redis:running", "main:postgres:running"]);
    const buckets = doc(await nd(["buckets", "list", ...projectArgs, "--json"], as)).items as { name: string; status: string; attachments: { app: string }[] }[];
    expect(buckets).toEqual([expect.objectContaining({ name: "files", status: "running", attachments: [expect.objectContaining({ app: "data-app" })] })]);
    const deployments = doc(await nd(["deployments", "list", "--app", "data-app", ...projectArgs, "--json"], as)).items as { status: string }[];
    expect(deployments.some((d) => d.status === "live")).toBe(true);
  }, 30 * 60_000);

  step("6. the restored app writes again to all three, so the restored key opens its secrets; B takes its own first backup (guide 12.5 last list)", async () => {
    const wrote = await visit(B, appHost, `/write?v=${later}`);
    expect(wrote.status, wrote.body).toBe(200);
    expect(await readApp(B, appHost)).toEqual({ postgres: later, redis: later, bucket: later });

    const as = { token: agentToken, server: forwarderB!.url };
    const started = await nd(["backups", "run", "platform", "--json"], as);
    expect(started.code, why(started)).toBe(0);
    await backupsDone(["platform"], doc(started).items, as);
  }, 20 * 60_000);
});
