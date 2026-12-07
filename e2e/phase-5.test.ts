import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "../apps/server/test/slow.ts";
import { docker, newStack, publicHost, publicUrl, sleep, startForwarder, until, viaPort, type Answer } from "../apps/server/test/stack.ts";

// The end-to-end test of phase 5 (task 5.6), on a throwaway server installed by the real installer, with the real `camp`
// command line as a child process, the way docs/agents/INSTALL.md sections 7.5 and 7.6 tell an agent to use it:
//   a Next.js app (e2e/fixtures/nextjs-isr) with a cron job, deployed twice: the second version serves the first one's fetched data
//   (data cache) and an optimised image straight from the image cache (`X-Nextjs-Cache: HIT`), has its own ISR page (Q-21), and while
//   the skew window lasts the first version's assets (`?dpl=`) and an RSC request with `x-deployment-id` are answered by the first
//   version (told apart by the `x-nextjs-deployment-id` answer header) and unlabelled ones by the second; once the window (1 minute) is over
//   all of them get the second. The cron job calls the app and a run is recorded as `succeeded`.
//   A second app with a `vercel.json` cron shows a job with the source `vercel.json`.
// Slow (two Next.js builds, a stack, a minute of window), so it runs only with the one switch:
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run --no-file-parallelism e2e/phase-5.test.ts
//
// What it does not do, and why:
//   - Check the memory of a 4 GB server. It prints `docker stats` of the app's two containers while both run (a measurement for the
//     report, not an assertion): this machine is not a 4 GB server.
//   - Test what an app does with CRON_SECRET beyond the container having it: the fixture's route does not check it (the guide says how an app should).
//   - The same stand-ins as core-loop.test.ts (documentation-range address, a forwarder for `camp`, the owner's setup done by the page's POST).

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const onHost = process.env.CAMP_E2E_ON_HOST === "1";
const stack = newStack(root, onHost);
const { names } = stack;
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e5-"));
const configDir = join(tmp, "nd-config"); // a login of its own: never the developer's
const ownerEmail = "owner@example.test";
const ownerPassword = "correct horse battery staple";

interface Ran { code: number | null; stdout: string; stderr: string }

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const doc = (r: Ran) => JSON.parse(r.stdout) as Json;
const events = (r: Ran) => r.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { event: string; data: Json });
const why = (r: Ran) => `exit ${r.code}\n--- stdout (tail)\n${r.stdout.slice(-1500)}\n--- stderr\n${r.stderr.slice(-1500)}`;
const deployedUrl = (r: Ran) => events(r).findLast((e) => e.event === "deployed")?.data.url as string;
const header = (a: Answer, name: string) => [a.headers?.[name]].flat()[0];

/** A visitor to an app's address, through Caddy. Retries when no answer came at all (Docker Desktop's published port) or the proxy had no live upstream yet. */
async function visit(url: string, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  let a: Answer = { body: "" };
  for (let i = 0; i < 10; i++) {
    a = await viaPort(stack.httpPort, new URL(url).host, path, { headers });
    if (!a.error && (a.status ?? 0) < 502) return a;
    await sleep(500);
  }
  return a;
}
/** An RSC navigation to /isr: a bare one is redirected to the same path with the `_rsc` token Next computes, which is then followed with the same headers. */
async function rsc(url: string, headers: Record<string, string>): Promise<Answer> {
  const first = await visit(url, "/isr", { rsc: "1", ...headers });
  const location = header(first, "location");
  return first.status === 307 && location ? visit(url, String(location), { rsc: "1", ...headers }) : first;
}
const image = (url: string) => visit(url, "/_next/image?url=%2Fsample.png&w=384&q=75", { accept: "image/webp" });
const fetchedAt = (a: Answer) => /fetched (?:<!-- -->)?([0-9TZ:.-]+)/.exec(a.body)?.[1] ?? "";
const chunksOf = (deploymentId: string) => docker(["exec", `nd-${deploymentId}`, "sh", "-c", "ls /app/.next/static/chunks"]).stdout.split(/\s+/).filter((f) => f.endsWith(".js"));

/** A copy of the fixture whose two client files carry `version` as a literal, so two builds have different chunks and pages. (`.env` files are not packed by `camp deploy`.) */
function fixtureCopy(dir: string, version: string): string {
  cpSync(join(root, "e2e/fixtures/nextjs-isr"), dir, { recursive: true });
  for (const file of ["app/isr/page.jsx", "app/isr/badge.jsx"]) {
    const path = join(dir, file);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("process.env.NEXT_PUBLIC_VERSION");
    writeFileSync(path, text.replaceAll("process.env.NEXT_PUBLIC_VERSION", JSON.stringify(version)));
  }
  return dir;
}

let brokenAt = "";
function step(name: string, fn: () => Promise<void>, timeoutMs: number) {
  it(name, async () => {
    if (brokenAt) throw new Error(`Not run: the step "${brokenAt}" failed first.`);
    try { await fn(); } catch (e) { brokenAt = name; throw e; }
  }, timeoutMs);
}

slowDescribe("phase 5: a Next.js app keeps its caches and open tabs across a deploy, and a cron job runs (follows docs/agents/INSTALL.md)", () => {
  let forwarder: { url: string; close: () => void } | undefined;
  const appIds: string[] = [];
  const projectArgs = ["--project", "web", "--app", "isr"];
  let jobId = "";
  let v1 = { id: "", url: "" };
  let v2 = { id: "", url: "" };
  let v1Data = "";
  let v1OnlyAsset = "";
  let v2LiveAt = 0;

  beforeAll(() => stack.prepare(), 300_000);

  afterAll(async () => {
    forwarder?.close();
    docker(["rm", "-f", names.server]); // the server first, so it cannot start a build or a container while the rest goes
    for (const appId of appIds) {
      const containers = docker(["ps", "-aq", "--filter", `label=dev.nomad-deploy.app=${appId}`]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
      const refs = docker(["image", "ls", "--filter", `label=dev.nomad-deploy.app=${appId}`, "--format", "{{.Repository}}:{{.Tag}}"]).stdout.split(/\s+/).filter((r) => r && !r.includes("<none>"));
      for (const ref of refs) docker(["rmi", "--no-prune", ref]);
      docker(["volume", "rm", `nomad-buildcache-${appId}`]);
      docker(["volume", "rm", `nomad-nextcache-${appId}`]);
    }
    stack.removeStack();
    rmSync(tmp, { recursive: true, force: true });
  }, 240_000);

  step("1. install, the owner's setup, the agent's token (guide 2, 5, 6)", async () => {
    const first = stack.install(["--public-url", publicUrl]);
    expect(first.code, first.stderr.slice(-3000)).toBe(0);
    const setup = (first.json.setupUrl as string).split("#token=")[1]!;
    const done = await viaPort(stack.httpPort, publicHost, "/v1/auth/setup", {
      method: "POST", headers: { "content-type": "application/json", origin: publicUrl }, body: JSON.stringify({ setupToken: setup, email: ownerEmail, password: ownerPassword }),
    });
    expect(done.status, done.body).toBe(201);
    const made = spawnSync("sh", [join(root, "install/camp-admin"), "token", "create", "--name", "install-agent", "--json"], { encoding: "utf8", env: { ...process.env, CAMP_SERVER_CONTAINER: names.server } });
    expect(made.status, made.stderr).toBe(0);
    forwarder = await startForwarder(stack.httpPort, publicHost);
    const login = await nd(["login", forwarder.url, "--token-stdin", "--json"], { input: (JSON.parse(made.stdout) as { secret: string }).secret });
    expect(login.code, why(login)).toBe(0);
  }, 25 * 60_000);

  step("2. an app, a cron job added before its first deploy, and a skew window of one minute (guide 7.5, 7.6)", async () => {
    expect((await nd(["projects", "create", "Web", "--json"])).code).toBe(0);
    expect((await nd(["apps", "create", "isr", "--project", "web", "--json"])).code).toBe(0);

    const dry = await nd(["cron", "add", "* * * * *", "/api/time", "--dry-run", "--json", ...projectArgs]);
    expect(dry.code, why(dry)).toBe(0);
    const added = await nd(["cron", "add", "* * * * *", "/api/time", "--json", ...projectArgs]);
    expect(added.code, why(added)).toBe(0);
    jobId = doc(added).id as string;
    expect(doc(added)).toMatchObject({ schedule: "* * * * *", timeZone: "UTC", path: "/api/time", enabled: true, source: "api" });
    const listed = doc(await nd(["cron", "list", "--json", ...projectArgs])).items as { id: string; lastRun: unknown }[];
    expect(listed).toEqual([expect.objectContaining({ id: jobId, lastRun: null })]);

    const set = await nd(["apps", "set", "isr", "--skew-window", "1", "--project", "web", "--json"]);
    expect(set.code, why(set)).toBe(0);
    expect(doc(await nd(["apps", "get", "isr", "--project", "web", "--json"])).skewProtectionMinutes).toBe(1);
  }, 120_000);

  step("3. version 1: the app answers, has CRON_SECRET, and its fetched data and an image are cached (guide 7.5)", async () => {
    const deploy = await nd(["deploy", fixtureCopy(join(tmp, "isr-v1"), "v1"), ...projectArgs, "--json"]);
    expect(deploy.code, why(deploy)).toBe(0);
    const created = events(deploy).find((e) => e.event === "created")!.data;
    appIds.push(created.app.id as string);
    v1 = { id: created.deployment.id as string, url: deployedUrl(deploy) };

    // The route the job calls answers 200; the job was added before this first deploy, so the container has the secret (the guide's first-deploy note).
    const time = await visit(v1.url, "/api/time");
    expect(time.status, time.body).toBe(200);
    const env = docker(["inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", `nd-${v1.id}`]).stdout;
    expect(env).toMatch(/^CRON_SECRET=\S{16,}$/m);
    expect(env).toContain(`NEXT_DEPLOYMENT_ID=${v1.id}`);

    v1Data = fetchedAt(await visit(v1.url, "/data"));
    expect(v1Data).not.toBe("");
    expect((await image(v1.url)).status).toBe(200); // the first request fills the cache
    expect(header(await image(v1.url), "x-nextjs-cache")).toBe("HIT");
    const page = await visit(v1.url, "/isr");
    expect(page.body).toContain("v1");
    expect(page.body).toContain(`?dpl=${v1.id}`);
  }, 25 * 60_000);

  step("4. version 2: v1's data and image cache are served, its ISR page is its own, v1's open tab keeps working (guide 7.5)", async () => {
    const deploy = await nd(["deploy", fixtureCopy(join(tmp, "isr-v2"), "v2"), ...projectArgs, "--json"]);
    expect(deploy.code, why(deploy)).toBe(0);
    v2LiveAt = Date.now();
    v2 = { id: events(deploy).find((e) => e.event === "created")!.data.deployment.id as string, url: deployedUrl(deploy) };
    expect(v2.id).not.toBe(v1.id);
    expect(v2.url).toBe(v1.url);

    // Caches that survive: v1's fetched data, and the image, a hit on the very first request.
    expect(fetchedAt(await visit(v2.url, "/data")), "the data cache of version 1").toBe(v1Data);
    const img = await image(v2.url);
    expect(img.status).toBe(200);
    expect(header(img, "x-nextjs-cache"), "the image cache of version 1").toBe("HIT");
    // Q-21: a rendered ISR page is the new version's own, with links to chunks that exist.
    const page = await visit(v2.url, "/isr");
    expect(page.body).toContain("v2");
    expect(page.body).toContain(`?dpl=${v2.id}`);
    expect(page.body).not.toContain(`?dpl=${v1.id}`);

    // Skew protection, inside the window. A client chunk only version 1 has: version 2 has no file of that name.
    const v2Chunks = new Set(chunksOf(v2.id));
    const only1 = chunksOf(v1.id).find((f) => !v2Chunks.has(f));
    expect(only1, "the two builds have different chunks").toBeDefined();
    v1OnlyAsset = `/_next/static/chunks/${only1}`;
    expect((await visit(v2.url, `${v1OnlyAsset}?dpl=${v1.id}`)).status, "v1's asset with ?dpl=<v1>").toBe(200);
    expect((await visit(v2.url, v1OnlyAsset)).status, "unlabelled, v2 has no such file: retried on v1").toBe(200);
    const tab = await rsc(v2.url, { "x-deployment-id": v1.id });
    expect(tab.status).toBe(200);
    expect(header(tab, "x-nextjs-deployment-id"), "an RSC request from a v1 tab is answered by v1").toBe(v1.id);
    expect(tab.body).toContain("v1");
    expect(header(await rsc(v2.url, {}), "x-nextjs-deployment-id"), "an unlabelled RSC request is v2's").toBe(v2.id);
    expect(header(await rsc(v2.url, { "x-deployment-id": v2.id }), "x-nextjs-deployment-id")).toBe(v2.id);

    // A measurement for the report (the old version costs one more container for the window), not an assertion.
    const stats = docker(["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}", `nd-${v1.id}`, `nd-${v2.id}`]).stdout;
    console.log(`memory with the old version kept for skew protection:\n${stats}`);
  }, 25 * 60_000);

  step("5. the cron job: a run is recorded as succeeded, and a run by hand too (guide 7.6)", async () => {
    const runs = async () => doc(await nd(["cron", "runs", jobId, "--json", ...projectArgs])).items as { outcome: string; statusCode: number | null; trigger: string }[];
    const run = await until("a recorded scheduled run that succeeded", 240, async () => (await runs()).find((x) => x.trigger === "schedule" && x.outcome === "succeeded"));
    expect(run).toMatchObject({ outcome: "succeeded", statusCode: 200 });
    const job = (doc(await nd(["cron", "list", "--json", ...projectArgs])).items as { lastRun: { outcome: string } | null; nextRunAt: string | null }[])[0]!;
    expect(job.lastRun).not.toBeNull();
    expect(job.nextRunAt).not.toBeNull();
    const manual = await nd(["cron", "run", jobId, "--json", ...projectArgs]);
    expect(manual.code, why(manual)).toBe(0);
    await until("the run by hand to succeed", 30, async () => (await runs()).find((x) => x.trigger === "manual" && x.outcome === "succeeded"));
  }, 10 * 60_000);

  step("6. the window ends: v1 stops and a request labelled with its id gets v2 (guide 7.5)", async () => {
    await until("version 1 to stop after the one-minute window", 300, () => docker(["ps", "-q", "--filter", `name=^nd-${v1.id}$`]).stdout.trim() === "");
    expect(Date.now() - v2LiveAt).toBeGreaterThan(55_000);
    expect(header(await rsc(v2.url, { "x-deployment-id": v1.id }), "x-nextjs-deployment-id")).toBe(v2.id);
    expect((await visit(v2.url, `${v1OnlyAsset}?dpl=${v1.id}`)).status).toBe(404);
    expect((await visit(v2.url, "/isr")).body).toContain("v2"); // v2 itself is untouched
  }, 10 * 60_000);

  step("7. a vercel.json cron in a second app becomes a job with the source vercel.json (guide 7.6)", async () => {
    const dir = join(tmp, "vercel-cron");
    cpSync(join(root, "e2e/fixtures/env-app-auto"), dir, { recursive: true });
    writeFileSync(join(dir, "vercel.json"), JSON.stringify({ crons: [{ path: "/plain", schedule: "0 5 * * *" }] }));
    expect((await nd(["apps", "create", "vc", "--project", "web", "--json"])).code).toBe(0);
    const deploy = await nd(["deploy", dir, "--project", "web", "--app", "vc", "--json"]);
    expect(deploy.code, why(deploy)).toBe(0);
    appIds.push(events(deploy).find((e) => e.event === "created")!.data.app.id as string);
    const jobs = await until("the job from vercel.json", 60, async () => {
      const items = doc(await nd(["cron", "list", "--json", "--project", "web", "--app", "vc"])).items as { schedule: string; path: string; timeZone: string; source: string }[];
      return items.length > 0 && items;
    });
    expect(jobs).toEqual([expect.objectContaining({ schedule: "0 5 * * *", path: "/plain", timeZone: "UTC", source: "vercel.json" })]);
  }, 25 * 60_000);
});
