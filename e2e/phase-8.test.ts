import { execSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { evaluateFlag, type FlagDefinition } from "../packages/schema/src/flags/evaluate.ts";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 8 (task 8.7): account-wide variables, storage, domains and flags, on one real install made by the real installer, with the real `camp`
// (the account pages' own API calls: /v1/env/shared, /v1/storage, GET and POST on domains):
//   the owner makes two projects, "alpha" and "beta", with an app each (e2e/fixtures/flags-app).
//   Variables: a shared variable linked to both projects reaches both apps at deploy; an app's own variable of the same name wins in its app only; and what is attached to the app
//     (a database's DATABASE_URL) beats a shared variable of that name.
//   Storage: one Postgres made on the account is connected to the app in alpha and the app in beta (one database, two projects); the apps' DATABASE_URL points at it.
//   Domains: a domain is added to alpha's app and the account's list shows it with its project, app and state.
//   Flags: a string flag with a 50% rollout is read by the deployed app through the built @onenomad/flags (from a packed tarball): the app's split of 40 user keys is the evaluator's
//     own, and when the owner turns the flag off the app answers the off value within the SDK's refresh window, with no new deployment and the same container.
// Slow (an install, two builds, a database): CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-8.test.ts
//
// Where the test stands in for something real: the same stand-ins as core-loop.test.ts (documentation-range address, a forwarder for `camp`, the owner's setup done by the page's
// POST); the account pages' API calls above; and the app's flags address. CAMP_FLAGS_URL is the server's public address, which is the documentation-range address here and cannot
// be reached from a container, so the fixture connects to Caddy by its name (E2E_FLAGS_VIA=caddy:80, as phase-6's E2E_S3_VIA does for buckets) with that address as the Host header,
// through the SDK's own `fetch` option; everything else (the variables injected at deploy, the token, the definitions route, the evaluator, the refresh) is the real thing.
// Not covered: a domain's DNS check and certificate, other flag types, the dashboard's pages.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e8-"));
const configDir = join(tmp, "nd-config"); // the owner's login of its own: never the developer's
const email = "owner@example.test";
const password = "correct horse battery staple";

interface Ran { code: number | null; stdout: string; stderr: string }
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l) as { event: string; data: Json }]; } catch { return []; } });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;

let server = ""; // the forwarder's address, once there is one
function nd(args: string[], o: { cwd?: string; input?: string } = {}): Promise<Ran> {
  const env = { ...process.env, NO_COLOR: "1", CAMP_CONFIG_DIR: configDir } as Record<string, string | undefined>;
  for (const k of ["CAMP_SERVER", "CAMP_TOKEN", "CAMP_PROJECT", "CAMP_DEBUG"]) delete env[k];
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

/** A call to the server's API as an account page makes it, with the owner's session (Caddy's published port, asked again when no answer came at all). */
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

/** A visitor to an app's address, through Caddy; asked again while the proxy has no live upstream or no answer came at all. */
async function visit(host: string, path: string): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 10; i++) {
    a = await viaPort(stack.httpPort, host, path);
    if (!a.error && (a.status ?? 0) < 502) return a;
    await sleep(500);
  }
  return a;
}
const visitJson = async (host: string, path: string) => JSON.parse((await visit(host, path)).body) as Json;

// ---- what the test made, for cleaning up: nothing else is touched ----
const appIds = new Set<string>();
const serviceIds = new Set<string>();

function removeVolume(name: string) {
  for (let i = 0; i < 60; i++) {
    const r = docker(["volume", "rm", name]);
    if (r.status === 0 || /no such volume/i.test(r.stderr)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
}
/** Removes what this run made on the Docker daemon and nothing else. Safe to run twice and with nothing there. */
function cleanUp() {
  docker(["rm", "-f", names.server]); // the server first, so it cannot start a build or a container while the rest goes
  const onNets = [names.apps, `${stack.id}-build`].flatMap((n) => docker(["ps", "-aq", "--filter", `network=${n}`]).stdout.split(/\s+/).filter(Boolean));
  const byApp = [...appIds].flatMap((id) => docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${id}`]).stdout.split(/\s+/).filter(Boolean));
  const all = [...new Set([...onNets, ...byApp])];
  if (all.length) docker(["rm", "-f", ...all]);
  for (const id of serviceIds) docker(["rm", "-f", `nd-svc-${id}`]);
  for (const id of appIds) {
    const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${id}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
    for (const ref of refs) docker(["rmi", "--no-prune", ref]);
    docker(["volume", "rm", `nomad-buildcache-${id}`]);
  }
  for (const id of serviceIds) { docker(["network", "rm", `nomad-svcnet-${id}`]); removeVolume(`nomad-svc-${id}`); }
  stack.removeStack();
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 8: shared variables, account storage, domains and flags on one install", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  let cookie = "";
  let alphaHost = "", betaHost = "", alphaApp = "";
  const apps = { alpha: join(tmp, "alpha-web"), beta: join(tmp, "beta-api") };
  const alpha = ["--project", "alpha", "--app", "web"];
  const beta = ["--project", "beta", "--app", "api"];
  const slug = "new-checkout";
  const keys = Array.from({ length: 40 }, (_, i) => `u${i}`);
  const legacy = "old", fresh = "fresh";
  /** What the evaluator itself gives each key for the 50% rollout: the app must agree with it exactly. */
  const definition: FlagDefinition = {
    slug, type: "string", variants: [{ name: "legacy", value: legacy }, { name: "new", value: fresh }], enabled: true, offVariant: "legacy", fallthrough: "new", rules: [],
    rollout: { by: "userId", split: [{ variant: "new", percent: 50 }, { variant: "legacy", percent: 50 }] },
  };
  const expected = Object.fromEntries(keys.map((k) => [k, evaluateFlag(definition, { userId: k }).value as string]));

  const interrupted = () => { cleanUp(); };
  beforeAll(() => {
    stack.prepare();
    process.once("exit", interrupted);
    process.once("SIGINT", () => { interrupted(); process.exit(130); });
    process.once("SIGTERM", () => { interrupted(); process.exit(143); });
  }, 600_000);

  afterAll(async () => {
    forwarder?.close();
    if (!process.env.CAMP_E2E_KEEP) { cleanUp(); rmSync(tmp, { recursive: true, force: true }); } // CAMP_E2E_KEEP=1 leaves the install for a look at what failed: remove it yourself
    process.removeListener("exit", interrupted);
  }, 600_000);

  step("1. install, the owner's setup and login, two projects with an app each, the SDK packed into the fixture (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await api("POST", "/v1/auth/setup", { setupToken: setup, email, password });
    expect(done.status, done.body).toBe(201);
    const signIn = await api("POST", "/v1/auth/sign-in", { email, password });
    expect(signIn.status, signIn.body).toBe(200);
    cookie = cookieOf(signIn);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    server = forwarder.url;
    // The token the dashboard's Tokens page would make, with the elevated scopes domains and flags need.
    const made = await api("POST", "/v1/tokens", { name: "owner-cli", scopes: ["deploy", "logs:read", "domains", "flags:read", "flags:write", "secrets:read"] }, cookie);
    expect(made.status, made.body).toBe(201);
    const login = await nd(["login", server, "--token-stdin", "--json"], { input: made.json.secret as string });
    expect(login.code, why(login)).toBe(0);

    for (const [name, app] of [["Alpha", "web"], ["Beta", "api"]] as const) {
      expect((await nd(["projects", "create", name, "--json"])).code).toBe(0);
      const r = await nd(["apps", "create", app, "--project", name.toLowerCase(), "--json"]);
      expect(r.code, why(r)).toBe(0);
      appIds.add(doc(r).id as string);
    }
    alphaApp = [...appIds][0]!;

    // The SDK is not published: build it and pack it, as packages/cli/test/packaging.test.ts packs the CLI, and put the tarball in each copy of the fixture.
    execSync("pnpm --filter @onenomad/flags... build", { cwd: root, stdio: "pipe" });
    const packed = join(tmp, "packed");
    mkdirSync(packed);
    execSync(`pnpm pack --pack-destination "${packed}"`, { cwd: join(root, "packages/flags"), stdio: "pipe" });
    const tarball = join(packed, readdirSync(packed).find((f) => f.endsWith(".tgz"))!);
    for (const dir of Object.values(apps)) {
      cpSync(join(root, "e2e/fixtures/flags-app"), dir, { recursive: true });
      cpSync(tarball, join(dir, "flags.tgz"));
    }
    // The apps ask Caddy by name for the definitions (see the header).
    for (const a of [alpha, beta]) expect((await nd(["env", "set", "E2E_FLAGS_VIA", "--json", ...a], { input: "caddy:80" })).code).toBe(0);
  }, 25 * 60_000);

  step("2. a database made on the account is connected to an app in each project; a shared variable is set and linked to both (guide: storage, variables)", async () => {
    const made = await nd(["db", "create", "main", "--json"]); // no --project: it belongs to the account
    expect(made.code, why(made)).toBe(0);
    serviceIds.add(doc(made).id as string);
    await until("the database to run", 600, async () => {
      const dbs = doc(await nd(["db", "list", "--json"])).items as { status: string }[];
      if (dbs.some((d) => d.status === "failed")) throw new Error(`failed: ${JSON.stringify(dbs)}`);
      return dbs.length === 1 && dbs[0]!.status === "running";
    });
    for (const [project, app] of [["alpha", "web"], ["beta", "api"]]) {
      const r = await nd(["db", "attach", "main", "--app", app, "--project", project, "--json"]);
      expect(r.code, why(r)).toBe(0);
    }

    // The shared variables: one for everyone, one the alpha app will override, and a DATABASE_URL that the attached database must beat.
    for (const [key, value] of [["GREETING", "hello from the account"], ["LIMIT", "shared-limit"], ["DATABASE_URL", "postgres://u:p@not-the-database:5432/x"]] as const) {
      const r = await nd(["env", "set", key, "--shared", "--projects", "alpha,beta", "--json"], { input: value });
      expect(r.code, why(r)).toBe(0);
    }
    const own = await nd(["env", "set", "LIMIT", "--json", ...alpha], { input: "alpha-own-limit" });
    expect(own.code, why(own)).toBe(0);

    // As the pages read them: the database lists both apps, and the shared variables are linked to both projects.
    const stores = await api("GET", "/v1/storage", undefined, cookie);
    expect(stores.status, stores.body).toBe(200);
    const main = (stores.json.services as { slug: string; attachments: { project: string; app: string }[] }[]).find((s) => s.slug === "main")!;
    expect(main.attachments.map((a) => `${a.project}/${a.app}`).sort()).toEqual(["alpha/web", "beta/api"]);
    const shared = await api("GET", "/v1/env/shared", undefined, cookie);
    expect(shared.status, shared.body).toBe(200);
    expect(JSON.stringify(shared.json)).toContain("GREETING");
  }, 20 * 60_000);

  step("3. the account's domain list takes a domain for alpha's app and shows it with its project and app", async () => {
    const added = await nd(["domains", "add", "shop.alpha.example.test", ...alpha, "--json"]);
    expect(added.code, why(added)).toBe(0);
    const listed = await api("GET", "/v1/domains", undefined, cookie); // what the account Domains page reads
    expect(listed.status, listed.body).toBe(200);
    expect(listed.json.items).toEqual([expect.objectContaining({ hostname: "shop.alpha.example.test", project: expect.objectContaining({ slug: "alpha" }), app: expect.objectContaining({ slug: "web" }), status: "pending" })]);
    const byCli = doc(await nd(["domains", "list", "--json"])).items as { hostname: string }[];
    expect(byCli.map((d) => d.hostname)).toEqual(["shop.alpha.example.test"]);
  }, 5 * 60_000);

  step("4. a flag with a 50% rollout, then both apps are deployed (the variables are injected at deploy)", async () => {
    const project = ["--project", "alpha"];
    const created = await nd(["flags", "create", slug, "--type", "string", "--variant", `legacy=${legacy}`, "--variant", `new=${fresh}`, "--off-variant", "legacy", "--fallthrough", "new", ...project, "--json"]);
    expect(created.code, why(created)).toBe(0);
    for (const args of [["set", slug, "--on", "--env", "production"], ["rollout", slug, "--env", "production", "--split", "new=50,legacy=50"]]) {
      const r = await nd(["flags", ...args, ...project, "--json"]);
      expect(r.code, why(r)).toBe(0);
    }
    // Both builds at once: the apps are independent.
    const [a, b] = await Promise.all([nd(["deploy", apps.alpha, ...alpha, "--json"]), nd(["deploy", apps.beta, ...beta, "--json"])]);
    expect(a.code, why(a)).toBe(0);
    expect(b.code, why(b)).toBe(0);
    alphaHost = new URL(events(a).findLast((e) => e.event === "deployed")!.data.url as string).host;
    betaHost = new URL(events(b).findLast((e) => e.event === "deployed")!.data.url as string).host;
  }, 40 * 60_000);

  step("5. the shared variable reached both apps; the app's own variable won in its app only; the attached database beat the shared DATABASE_URL; one database serves both", async () => {
    const [a, b] = [await visitJson(alphaHost, "/env"), await visitJson(betaHost, "/env")];
    expect(a).toMatchObject({ GREETING: "hello from the account", LIMIT: "alpha-own-limit", databaseHost: "main", flagsUrl: true, flagsToken: true });
    expect(b).toMatchObject({ GREETING: "hello from the account", LIMIT: "shared-limit", databaseHost: "main", flagsUrl: true, flagsToken: true });
  }, 5 * 60_000);

  step("6. the deployed app sees the 50% rollout (the evaluator's own split), then the flag turned off, with no new deployment", async () => {
    const query = `/flag?slug=${slug}&keys=${keys.join(",")}`;
    const seen = await until("the app to read the flag from the server", 120, async () => {
      const r = await visitJson(alphaHost, query);
      return Object.values(r.values as Record<string, string>).every((v) => v !== "fallback") && r;
    });
    expect(seen.values).toEqual(expected);
    const fresh50 = keys.filter((k) => expected[k] === fresh).length;
    expect(fresh50, "roughly half of the keys").toBeGreaterThan(10);
    expect(fresh50).toBeLessThan(30);

    const deploymentsBefore = (doc(await nd(["deployments", "list", ...alpha, "--json"])).items as { id: string }[]).map((d) => d.id);
    const containerBefore = docker(["ps", "-q", "--filter", `label=dev.nomad-deploy.app=${alphaApp}`]).stdout.trim();
    expect(containerBefore).not.toBe("");

    const off = await nd(["flags", "set", slug, "--off", "--env", "production", "--project", "alpha", "--json"]);
    expect(off.code, why(off)).toBe(0);
    // The SDK looks again every five seconds.
    const after = await until("the app to serve the off value to everyone", 60, async () => {
      const r = await visitJson(alphaHost, query);
      return Object.values(r.values as Record<string, string>).every((v) => v === legacy) && r;
    });
    expect(Object.keys(after.values)).toEqual(keys);
    expect((doc(await nd(["deployments", "list", ...alpha, "--json"])).items as { id: string }[]).map((d) => d.id)).toEqual(deploymentsBefore);
    expect(docker(["ps", "-q", "--filter", `label=dev.nomad-deploy.app=${alphaApp}`]).stdout.trim(), "the same container: no redeploy").toBe(containerBefore);
  }, 10 * 60_000);
});
