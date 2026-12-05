// A local server with made-up data, for working on the dashboard: `node apps/server/test/dashboard-dev.ts` from the repository
// root, after `pnpm --filter @onenomad/dashboard build`. Then open http://127.0.0.1:3000 and sign in with the test owner below.
// Or run `pnpm --filter @onenomad/dashboard dev` beside it for a reloading dashboard on http://127.0.0.1:5173.
//
// `--github` (or `--github=fresh`) adds the fake GitHub with repositories; see the GitHub block near the end.
// It is the real server and API (createServer, the real handlers, a throwaway Postgres in Docker); only the deployments are
// written straight to the database, with logs, so every state shows without building anything. One deployment of "api" keeps
// building, going live and starting again, so the live log stream and the step changes can be watched. No job worker runs and
// nothing is deployed. Not a test: vitest only runs *.test.ts. Stop it with Ctrl+C; the Postgres container goes with it.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { DeploymentStepName } from "@onenomad/schema/entities/deployment";
import { realExperienceScore } from "@onenomad/schema/insights/score";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { fillPath, type Route, type RouteBody } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { hashPassword } from "../src/auth/password.ts";
import { createSession } from "../src/auth/sessions.ts";
import { createDb, migrateDb } from "../src/db/client.ts";
import { uploadPath } from "../src/build/upload.ts";
import type { GarageOps } from "../src/buckets/garage-ops.ts";
import { app as appTable, backup as backupTable, bucket as bucketTable, deployment, environment, hostSample, insightDaily, requestMetric, service as serviceTable, sourceUpload, token, usageHourly, usageSample } from "../src/db/schema.ts";
import { addTo } from "../src/metrics/hist.ts";
import { rollUp as rollUpMetrics } from "../src/metrics/store.ts";
import { HOUR_MS } from "../src/usage/maths.ts";
import { rollUp } from "../src/usage/store.ts";
import { containerName } from "../src/deploy/names.ts";
import { dirname, resolve } from "node:path";
import { diagnose } from "../src/deploy/diagnose.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import type { Deps } from "../src/http/deps.ts";
import { createServer } from "../src/http/server.ts";
import { appendLog, closeLog, type LogStep } from "../src/logs/store.ts";
import { seedOrganisation, seedServer, seedUser } from "./db.ts";
import { startFakeGitHub } from "./fake-github.ts";

// Test values for this throwaway server only.
const OWNER_EMAIL = process.env.CAMP_DEV_EMAIL ?? "owner@example.test";
const OWNER_PASSWORD = "dashboard-dev-password";
const PORT = Number(process.env.CAMP_DEV_PORT ?? 3000);
// CAMP_DEV_HOST=localhost keeps this server's sign-in cookie apart from another dev server on 127.0.0.1 (cookies ignore ports).
const BASE = `http://${process.env.CAMP_DEV_HOST ?? "127.0.0.1"}:${PORT}`;

// `--github` starts the fake GitHub (test/fake-github.ts) beside it, with a few repositories, and connects this server to it; `--github=fresh` leaves it unconnected.
const githubFlag = process.argv.find((a) => a === "--github" || a.startsWith("--github="));
const fake = githubFlag ? await startFakeGitHub() : null;

const pg = await new PostgreSqlContainer("postgres:17.6-alpine").start();
const db = createDb(pg.getConnectionUri());
await migrateDb(db);
const dataDir = mkdtempSync(join(tmpdir(), "nd-dashboard-dev-"));
const deps: Deps = {
  db, key: randomBytes(32), clock: () => new Date(),
  config: {
    dataDir, publicBaseUrl: BASE, caddyAdminUrl: "http://127.0.0.1:1", cookie: cookieSettings(BASE), maxUploadBytes: 5 * 1024 * 1024,
    trustProxy: false, sseHeartbeatMs: 15_000, version: "0.0.0-dev",
    dashboardDir: fileURLToPath(new URL("../../dashboard/dist/", import.meta.url)),
    ...(fake ? { githubWebUrl: fake.url, githubApiUrl: fake.url } : {}),
  },
};
const app = await createServer(deps);

const org = await seedOrganisation(db, "Tidewater");
await seedServer(db, org.id, "203.0.113.24");
const owner = await seedUser(db, org.id, await hashPassword(OWNER_PASSWORD), { email: OWNER_EMAIL, isOwner: true });
const session = await createSession(db, { userId: owner.id, organisationId: org.id });
const headers = { cookie: `${deps.config.cookie.name}=${session.token}`, origin: BASE };

async function call<R extends Route>(route: R, params: Record<string, string>, body?: RouteBody<R>) {
  const res = await app.inject({ method: route.method, url: fillPath(route.path, params), headers, ...(body === undefined ? {} : { payload: body as object }) });
  if (res.statusCode >= 300) throw new Error(`${route.operationId}: ${res.statusCode} ${res.body}`);
  return res.json();
}

const project = async (name: string, slug: string) => (await call(routes.projectsCreate, {}, { name, slug })) as { id: string; slug: string };
const newApp = async (p: { id: string }, name: string, extra: Record<string, unknown> = {}) => {
  const a = (await call(routes.appsCreate, { project: p.id }, { name, ...extra } as RouteBody<typeof routes.appsCreate>)) as { id: string; slug: string; port: number; memoryLimitMb: number };
  const [env] = await db.select().from(environment).where(eq(environment.appId, a.id));
  return { ...a, envId: env!.id };
};
const newToken = async (name: string, scopes: string[], projectIds: string[] | null) =>
  ((await call(routes.tokensCreate, {}, { name, scopes, projectIds } as RouteBody<typeof routes.tokensCreate>)) as { id: string }).id;

const tidewater = await project("Tidewater Bookings", "tidewater");
const ledger = await project("Ledgerline", "ledgerline");
const status = await project("status", "status");
const marginalia = await project("Marginalia Reading Club", "marginalia");
const web = await newApp(tidewater, "web", { healthCheckPath: "/api/health" });
const api = await newApp(tidewater, "api", { port: 8080, healthCheckPath: "/health", memoryLimitMb: 768 });
const ledgerApp = await newApp(ledger, "app");
const statusApp = await newApp(status, "status", { port: 8080 });
await newApp(marginalia, "site");

const laptop = await newToken("claude-code-laptop", ["deploy", "logs:read", "rollback"], null);
const ci = await newToken("ci-deployer", ["deploy", "logs:read"], [tidewater.id]);
await newToken("ops-cleanup", ["deploy", "logs:read", "delete"], [ledger.id]);
const old = await newToken("old-laptop", ["deploy"], null);
await call(routes.tokensRevoke, { token: old });
await db.update(token).set({ lastUsedAt: new Date(Date.now() - 12 * 60_000) }).where(eq(token.id, laptop));

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const allSteps: DeploymentStepName[] = ["build", "start_container", "health_check", "switch_traffic"];

const buildLines = [
  ["stdout", "Detected Next.js 16.2.1 from package.json"], ["stdout", "Using Node 24 (from engines)"], ["stdout", "npm ci"],
  ["stderr", "npm warn deprecated inflight@1.0.6: This module is not supported"], ["stdout", "added 412 packages in 17s"],
  ["stdout", "npm run build"], ["stdout", "> tidewater-web@2.14.0 build"], ["stdout", "> next build"], ["stdout", "   Creating an optimized production build ..."],
  ["stdout", " ✓ Compiled successfully in 21.4s"], ["stdout", "   Collecting page data ..."], ["stdout", " ✓ Generating static pages (14/14)"],
  ["system", "Image built: 184 MB"],
] as const;
const deployLines: [LogStep, string, string][] = [
  ["start_container", "system", "Starting container with 512 MB memory and 1 CPU"], ["start_container", "stdout", "> next start"],
  ["start_container", "stdout", "   ▲ Next.js 16.2.1"], ["start_container", "stdout", "   - Local: http://0.0.0.0:3000"], ["start_container", "stdout", " ✓ Ready in 412ms"],
  ["health_check", "system", "Health check GET :3000/api/health answered 200 after 2s"], ["switch_traffic", "system", "Traffic switched to this version"],
];

async function writeLog(id: string, start: Date, lines: [LogStep, string, string][]) {
  const target = { dataDir, deploymentId: id };
  for (const [i, [step, stream, text]] of lines.entries()) await appendLog(target, { step, stream: stream as "stdout", text, timestamp: new Date(start.getTime() + i * 1700) });
  await closeLog(target);
}

async function seedDeployment(a: { id: string; envId: string }, o: {
  status: "live" | "superseded" | "failed" | "cancelled"; at: number; seconds: number; by?: string | null; failedStep?: DeploymentStepName; failure?: ReturnType<typeof diagnose>; rollbackOf?: string; id?: string; keepSource?: boolean;
}) {
  const id = o.id ?? newId(idPrefixes.deployment);
  const created = ago(o.at);
  const end = new Date(created.getTime() + o.seconds * 1000);
  const failedAt = o.failedStep ? allSteps.indexOf(o.failedStep) : -1;
  const steps = allSteps.map((name, i) => ({
    name,
    status: (failedAt === -1 ? (o.status === "cancelled" && i > 0 ? "skipped" : "succeeded") : i < failedAt ? "succeeded" : i === failedAt ? "failed" : "skipped") as "succeeded",
    startedAt: failedAt !== -1 && i > failedAt ? null : new Date(created.getTime() + (i === 0 ? 0 : o.seconds * 1000 * (0.8 + i * 0.05))).toISOString(),
    finishedAt: failedAt !== -1 && i > failedAt ? null : new Date(created.getTime() + o.seconds * 1000 * (i === 3 ? 1 : 0.8 + (i + 1) * 0.05)).toISOString(),
  }));
  // A kept source (a row and an archive on disk) lets this deployment be redeployed; the others answer source_removed.
  const uploadId = newId(idPrefixes.sourceUpload);
  if (o.keepSource) {
    const file = uploadPath(dataDir, uploadId);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from([0x1f, 0x8b]));
    await db.insert(sourceUpload).values({ id: uploadId, organisationId: org.id, appId: a.id, storagePath: `uploads/${uploadId}.tar.gz`, sizeBytes: 2 });
  }
  await db.insert(deployment).values({
    id, organisationId: org.id, appId: a.id, environmentId: a.envId, ref: uploadId, sourceUploadId: o.keepSource ? uploadId : null,
    image: o.status === "failed" && o.failedStep === "build" ? null : `nomad/${a.id}:${id}`, status: o.status, steps, failure: o.failure ?? null,
    configSnapshot: o.rollbackOf ? { rollback: { toDeploymentId: o.rollbackOf } } : null,
    actorType: o.by ? "token" : "user", actorUserId: owner.id, actorTokenId: o.by ?? null, createdAt: created, startedAt: created, finishedAt: end,
  });
  const lines: [LogStep, string, string][] = buildLines.map(([s, t]) => ["build", s, t]);
  if (o.failedStep !== "build") lines.push(...deployLines.slice(0, o.failedStep ? 5 : undefined));
  await writeLog(id, created, lines);
  return id;
}

await seedDeployment(web, { status: "superseded", at: 9 * 24 * 60 * MIN, seconds: 129 });
const webPrevious = await seedDeployment(web, { status: "superseded", at: 3 * 24 * 60 * MIN, seconds: 62, by: laptop });
// So a rollback's dry run of web finds an image: the Postgres image under that deployment's tag. Only the plan is meant to be
// looked at; confirming would start Postgres as the app, which then fails its health check (and no proxy is running anyway).
const rollbackImage = `nomad/${web.id}:${webPrevious}`;
execFileSync("docker", ["tag", "postgres:17.6-alpine", rollbackImage]);
const webLive = await seedDeployment(web, { status: "live", at: 3 * 60 * MIN, seconds: 64 });
// web's live version "runs": a tiny container under its name prints request lines, so the app's Logs screen has output.
// Confirming a redeploy queues a build that stays queued: no job worker runs here.
const runtimeContainer = containerName(webLive);
execFileSync("docker", ["run", "-d", "--rm", "--name", runtimeContainer, "--memory", "16m", "--entrypoint", "sh", "postgres:17.6-alpine", "-c",
  'echo "> tidewater-web@2.14.0 start"; echo "Ready on 0.0.0.0:3000"; while true; do for p in /api/bookings /api/slots /api/health /book; do echo "GET $p 200 $((RANDOM % 60 + 3))ms"; sleep 2; done; echo "WARN slow query: bookings by day took 812ms" >&2; done']);
const wrongPortLines = ["> tidewater-web@2.14.0 start", "> next start -p 8080", "   ▲ Next.js 16.2.1", "   - Local: http://localhost:8080", " ✓ Ready in 412ms"];
const webFailedId = newId(idPrefixes.deployment);
await seedDeployment(web, {
  id: webFailedId, status: "failed", at: 12 * MIN, seconds: 77, by: laptop, failedStep: "health_check", keepSource: true,
  failure: diagnose({
    step: "health_check", deploymentId: webFailedId, appSlug: "web", port: 3000, memoryLimitMb: 512, lastLines: wrongPortLines,
    container: { exited: false, exitCode: null, oomKilled: false }, check: { port: 3000, path: "/api/health", saw: "refused", waitedSeconds: 60 }, liveDeploymentId: webLive,
  }),
});

const apiOld = await seedDeployment(api, { status: "superseded", at: 26 * 60 * MIN, seconds: 58, by: ci });
await seedDeployment(api, { status: "live", at: 5 * 60 * MIN, seconds: 2, rollbackOf: apiOld });

await seedDeployment(ledgerApp, {
  status: "failed", at: 40 * MIN, seconds: 31, failedStep: "build",
  failure: diagnose({
    step: "build", deploymentId: "dep_x", appSlug: "app", port: 3000, memoryLimitMb: 512, buildStep: "build: npm run build", liveDeploymentId: null,
    lastLines: ["> ledgerline@0.4.0 build", "> tsc -p . && vite build", "src/invoices/export.ts(42,7): error TS2322: Type 'string' is not assignable to type 'number'.", "Found 1 error in src/invoices/export.ts:42"],
  }),
});
await seedDeployment(ledgerApp, { status: "cancelled", at: 2 * 60 * MIN, seconds: 14, failure: diagnose({ step: "build", deploymentId: "dep_x", appSlug: "app", port: 3000, memoryLimitMb: 512, lastLines: [], cancelled: true, cancelledBy: OWNER_EMAIL, liveDeploymentId: null }) });
await seedDeployment(statusApp, { status: "live", at: 20 * 24 * 60 * MIN, seconds: 48 });

// Usage (task 7.4): web's live version and the server, a minute at a time for a day and an hour at a time for a week, as the sampler and its roll-up leave them.
// The app was stopped for 25 minutes about 3 hours ago, so the charts show a gap.
{
  const MB = 1024 * 1024;
  const now = Math.floor(Date.now() / MIN) * MIN;
  const wave = (i: number, period: number, lo: number, hi: number) => lo + ((Math.sin((i / period) * Math.PI * 2) + 1) / 2) * (hi - lo);
  const samples = Array.from({ length: 24 * 60 }, (_, k) => k).filter((k) => k < 180 - 25 || k > 180).map((k) => {
    const i = 24 * 60 - k;
    return {
      deploymentId: webLive, at: new Date(now - k * MIN), appId: web.id, environmentId: web.envId, cpu: wave(i, 90, 3, 38) + (i % 7), mem: Math.round(wave(i, 400, 140, 260) * MB), memLimit: 512 * MB,
      netRx: Math.round(wave(i, 60, 2, 90) * 1024), netTx: Math.round(wave(i, 60, 40, 900) * 1024), blkR: 0, blkW: i % 10 === 0 ? 256 * 1024 : 0, disk: Math.round((180 + i / 400) * MB),
    };
  });
  await db.insert(usageSample).values(samples);
  await rollUp(db, new Date(now - 24 * HOUR_MS + 2 * HOUR_MS));
  const week = Array.from({ length: 7 * 24 }, (_, h) => ({ h, at: new Date(Math.floor(now / HOUR_MS) * HOUR_MS - (h + 25) * HOUR_MS) })).map(({ h, at }) => {
    const i = 7 * 24 - h;
    return {
      deploymentId: webLive, hour: at, appId: web.id, environmentId: web.envId, samples: 60, cpuAvg: wave(i, 30, 4, 30), cpuMax: wave(i, 30, 20, 70), memAvg: wave(i, 50, 150, 240) * MB, memMax: Math.round(wave(i, 50, 200, 300) * MB), memLimit: 512 * MB,
      netRxAvg: wave(i, 24, 2, 60) * 1024, netTxAvg: wave(i, 24, 30, 600) * 1024, blkRAvg: 0, blkWAvg: 8 * 1024, diskAvg: (170 + i / 40) * MB,
    };
  });
  await db.insert(usageHourly).values(week);
  // Request metrics (task 9.1 and 9.2): web, a minute at a time for 2 days (a quiet stretch, a burst of 5xx a while ago), as the follower and its roll-up leave them. The other apps have none, so their Observability shows the empty state.
  const routesOf: [string, number, number, number][] = [["/", 40, 30, 4000], ["/api/bookings", 25, 60, 900], ["/api/slots", 20, 45, 700], ["/api/bookings/:id", 10, 120, 600], ["/book", 8, 90, 15000], ["/_next/static/:hash", 30, 8, 60000]];
  const metricRows: (typeof requestMetric.$inferInsert)[] = [];
  for (let k = 0; k < 2 * 24 * 60; k++) {
    if (k % 97 > 90) continue; // a quiet minute
    const i = 2 * 24 * 60 - k;
    const load = wave(i, 360, 0.3, 1);
    for (const [route, share, ms, size] of routesOf) {
      const n = Math.round((share * load * (1 + (i % 5) / 10)) / 4);
      if (n === 0) continue;
      const bad = k > 300 && k < 330 && route.startsWith("/api") ? Math.ceil(n / 2) : 0;
      for (const [sc, count] of [[2, n - bad], [4, route === "/book" ? 1 : 0], [5, bad]] as const) {
        if (count <= 0) continue;
        const hist: Record<string, number> = {};
        addTo(hist, ms * (1 + wave(i, 50, 0, 1)), Math.max(1, count - 1));
        addTo(hist, ms * 6, 1);
        metricRows.push({ appId: web.id, environmentId: web.envId, at: new Date(now - k * MIN), route, statusClass: sc, requests: count, bytes: count * size, hist });
      }
    }
  }
  for (let i = 0; i < metricRows.length; i += 1000) await db.insert(requestMetric).values(metricRows.slice(i, i + 1000));
  await rollUpMetrics(db, new Date(Math.floor(now / HOUR_MS) * HOUR_MS - 2 * 24 * HOUR_MS));
  // Speed Insights (task 9.4): the daily figures of web for 30 days, as the roll-up leaves them: mobile slower than desktop, /book the slowest page, and the last
  // week getting worse (a deploy). status has it on too, a little. The other apps have it off, so their tab shows the switch and the one script line.
  const day = (back: number) => new Date(Math.floor(now / (24 * HOUR_MS)) * 24 * HOUR_MS - back * 24 * HOUR_MS).toISOString().slice(0, 10);
  const insightRows: (typeof insightDaily.$inferInsert)[] = [];
  const figure = (appId: string, environmentId: string, deploymentId: string, back: number, route: string, device: "mobile" | "desktop", views: number, slow: number) => {
    if (back % 11 === 10) return; // a day with no report: the line breaks
    const k = slow * (device === "mobile" ? 1.45 : 1) * (back < 7 ? 1.18 : 1) * (1 + wave(back, 9, 0, 0.12));
    const f = { lcp: Math.round(1500 * k), inp: Math.round(130 * k), cls: Math.round(0.05 * k * 1000) / 1000, fcp: Math.round(900 * k), ttfb: Math.round(280 * k) };
    insightRows.push({ appId, environmentId, day: day(back), route, device, deploymentId, samples: views, ...f, score: realExperienceScore(f) });
  };
  for (let back = 0; back < 30; back++) {
    for (const [route, views, slow] of [["/", 400, 1], ["/book", 220, 1.7], ["/bookings/:id", 90, 1.2], ["/pricing", 60, 0.8]] as const) {
      figure(web.id, web.envId, webLive, back, route, "desktop", Math.round(views * (1 + wave(back, 7, 0, 0.3))), slow);
      figure(web.id, web.envId, webLive, back, route, "mobile", Math.round(views * 0.8), slow);
    }
    figure(statusApp.id, statusApp.envId, "", back, "/", "desktop", 40, 0.7);
  }
  await db.insert(insightDaily).values(insightRows);
  await db.update(appTable).set({ insightsEnabled: true }).where(inArray(appTable.id, [web.id, statusApp.id]));
  await db.insert(hostSample).values(Array.from({ length: 7 * 24 * 60 }, (_, k) => ({
    at: new Date(now - k * MIN), cpu: wave(7 * 24 * 60 - k, 120, 6, 52), memUsed: Math.round(wave(7 * 24 * 60 - k, 900, 2.1, 3.4) * 1024 * MB), memTotal: 8 * 1024 * MB,
    diskFree: Math.round((52 - (7 * 24 * 60 - k) / 6000) * 1024 * MB), diskTotal: 80 * 1024 * MB,
  })));
}

// One deployment of "api" that builds, goes live, and starts again, written the way the build and deploy jobs write it.
async function liveCycle(): Promise<void> {
  const id = newId(idPrefixes.deployment);
  const now = new Date();
  const steps = allSteps.map((name) => ({ name, status: "pending" as "pending" | "running" | "succeeded", startedAt: null as string | null, finishedAt: null as string | null }));
  steps[0] = { ...steps[0]!, status: "running", startedAt: now.toISOString() };
  await db.insert(deployment).values({ id, organisationId: org.id, appId: api.id, environmentId: api.envId, ref: newId(idPrefixes.sourceUpload), status: "building", steps, actorType: "token", actorUserId: owner.id, actorTokenId: ci, createdAt: now, startedAt: now });
  const target = { dataDir, deploymentId: id };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  for (const [stream, text] of [...buildLines, ...buildLines.slice(2, 10), ...buildLines.slice(10)]) { await appendLog(target, { step: "build", stream, text }); await sleep(2500); }
  const next = async (i: number, statusNow: "starting" | "checking") => {
    const t = new Date().toISOString();
    steps[i - 1] = { ...steps[i - 1]!, status: "succeeded", finishedAt: t };
    steps[i] = { ...steps[i]!, status: "running", startedAt: t };
    await db.update(deployment).set({ status: statusNow, steps, image: `nomad/${api.id}:${id}` }).where(eq(deployment.id, id));
  };
  await next(1, "starting");
  for (const [step, stream, text] of deployLines.slice(0, 5)) { await appendLog(target, { step, stream: stream as "stdout", text: text.replace("3000", "8080") }); await sleep(1500); }
  await next(2, "checking");
  await appendLog(target, { step: "health_check", stream: "system", text: deployLines[5]![2].replace("3000", "8080").replace("/api/health", "/health") }); await sleep(2000);
  await next(3, "checking");
  const t = new Date();
  steps[3] = { ...steps[3]!, status: "succeeded", finishedAt: t.toISOString() };
  await db.transaction(async (tx) => {
    await tx.update(deployment).set({ status: "superseded" }).where(and(eq(deployment.environmentId, api.envId), eq(deployment.status, "live")));
    await tx.update(deployment).set({ status: "live", steps, finishedAt: t }).where(eq(deployment.id, id));
  });
  await appendLog(target, { step: "switch_traffic", stream: "system", text: "Traffic switched to this version" });
  await closeLog(target);
  await sleep(45_000);
  return liveCycle();
}
void liveCycle();

// ---- GitHub (--github): repositories on the fake GitHub, a seeded connection, and a pretend build for each import.
// The real connect start refuses a server whose address is not https (GitHub needs one), and this one is http on 127.0.0.1, so the
// seeding runs the same flow as test/github-connect.test.ts with the public address set to https for its few calls, then back.
// "Continue with GitHub" in the browser therefore stops at that refusal here; `--github=fresh` shows that state.
if (fake) {
  const fixtures = resolve(import.meta.dirname, "../../../e2e/fixtures");
  const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const pkg = (o: object) => JSON.stringify(o, null, 2);
  const tiny = (name: string) => ({ "package.json": pkg({ name, scripts: { build: "vite build" }, devDependencies: { vite: "^6.0.0" } }), "package-lock.json": "{}", "index.html": `<h1>${name}</h1>` });
  fake.addRepository({ fullName: "fake-user/storefront", dir: resolve(fixtures, "nextjs"), private: false, pushedAt: days(3) });
  fake.addRepository({ fullName: "fake-user/landing", private: false, files: tiny("landing"), pushedAt: days(1) });
  fake.addRepository({
    fullName: "fake-user/platform", private: false, pushedAt: days(0.2),
    files: {
      "package.json": pkg({ name: "platform", private: true, workspaces: ["apps/*"] }), "package-lock.json": "{}",
      "apps/web/package.json": pkg({ name: "web", scripts: { build: "next build", start: "next start" }, dependencies: { next: "^15.0.0", react: "^19.0.0" } }), "apps/web/package-lock.json": "{}",
      "apps/api/package.json": pkg({ name: "api", scripts: { start: "node server.js" }, dependencies: { express: "^4.0.0" } }), "apps/api/server.js": "require('http').createServer((q, r) => r.end('ok')).listen(8080);\n",
    },
  });
  fake.addRepository({ fullName: "fake-user/env-app", dir: resolve(fixtures, "env-app"), private: true, pushedAt: days(12) });
  fake.addRepository({ fullName: "fake-user/site", dir: resolve(fixtures, "static-site"), private: false, pushedAt: days(400) });
  fake.addRepository({ fullName: "acme/ledger-api", dir: resolve(fixtures, "node-api"), ownerType: "Organization", private: true, pushedAt: days(6) });
  fake.addRepository({ fullName: "acme/broken-build", dir: resolve(fixtures, "broken"), private: false, ownerType: "Organization", pushedAt: days(2) });
  // Enough for a second page of the list (it shows twenty at a time).
  for (let i = 1; i <= 22; i++) fake.addRepository({ fullName: `fake-user/sandbox-${String(i).padStart(2, "0")}`, files: tiny(`sandbox-${i}`), private: false, pushedAt: days(30 + i * 9) });

  if (githubFlag !== "--github=fresh") {
    const PUBLIC = "https://nomad.test";
    const config = deps.config as { publicBaseUrl: string };
    const pathOf = (location: string) => { const u = new URL(location); return u.pathname + u.search; };
    const hop = async (url: string, form?: Record<string, string>) => {
      const res = await fetch(url, { method: form ? "POST" : "GET", redirect: "manual", ...(form ? { body: new URLSearchParams(form) } : {}) });
      if (res.status !== 302) throw new Error(`${url}: ${res.status}`);
      return res.headers.get("location")!;
    };
    const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie: headers.cookie, origin: PUBLIC } });
    config.publicBaseUrl = PUBLIC;
    try {
      const started = (await app.inject({ method: "POST", url: routes.githubManifestStart.path, headers: { cookie: headers.cookie, origin: PUBLIC }, payload: {} })).json();
      const callback = await hop(started.postUrl, { [started.formField]: JSON.stringify(started.manifest) });
      const installPage = (await get(pathOf(callback))).headers.location as string;
      const slug = installPage.split("/apps/")[1]!.split("/")[0]!;
      await get(pathOf(await hop(`${installPage}?account=fake-user`)));
      const acme = fake.install(slug, { account: "acme", accountType: "Organization" });
      const issued = (await app.inject({ method: "POST", url: routes.githubInstallStart.path, headers: { cookie: headers.cookie, origin: PUBLIC }, payload: {} })).json();
      await get(`/v1/github/setup?installation_id=${acme.id}&state=${encodeURIComponent(new URL(issued.installUrl).searchParams.get("state")!)}`);
    } finally { config.publicBaseUrl = BASE; }
  }

  // No job worker runs here, so an import's first deploy would stay queued: this plays the build out (a repository named broken-build fails).
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const pretendBuild = async (dep: { id: string; appId: string; environmentId: string; repository: string | null }) => {
    const target = { dataDir, deploymentId: dep.id };
    const steps = allSteps.map((name) => ({ name, status: "pending" as "pending" | "running" | "succeeded" | "failed", startedAt: null as string | null, finishedAt: null as string | null }));
    const move = async (i: number, statusNow: "building" | "starting" | "checking") => {
      const t = new Date().toISOString();
      if (i > 0) steps[i - 1] = { ...steps[i - 1]!, status: "succeeded", finishedAt: t };
      steps[i] = { ...steps[i]!, status: "running", startedAt: t };
      await db.update(deployment).set({ status: statusNow, steps, ...(i === 0 ? { startedAt: new Date() } : { image: `nomad/${dep.appId}:${dep.id}` }) }).where(eq(deployment.id, dep.id));
    };
    await move(0, "building");
    const broken = dep.repository?.endsWith("/broken-build") ?? false;
    for (const [stream, text] of buildLines.slice(0, broken ? 8 : 13)) { await appendLog(target, { step: "build", stream, text }); await sleep(600); }
    if (broken) {
      const lastLines = ["> broken@1.0.0 build", "> node build.js", "Error: build.js exited with code 1: the bundler could not resolve ./missing-module"];
      for (const text of lastLines) await appendLog(target, { step: "build", stream: "stderr", text });
      steps[0] = { ...steps[0]!, status: "failed", finishedAt: new Date().toISOString() };
      const failure = diagnose({ step: "build", deploymentId: dep.id, appSlug: "broken-build", port: 3000, memoryLimitMb: 512, buildStep: "build: npm run build", liveDeploymentId: null, lastLines });
      await db.update(deployment).set({ status: "failed", steps, failure, finishedAt: new Date() }).where(eq(deployment.id, dep.id));
      await closeLog(target);
      return;
    }
    await move(1, "starting");
    for (const [step, stream, text] of deployLines.slice(0, 5)) { await appendLog(target, { step, stream: stream as "stdout", text }); await sleep(500); }
    await move(2, "checking");
    await appendLog(target, { step: "health_check", stream: "system", text: deployLines[5]![2] }); await sleep(1000);
    await move(3, "checking");
    const t = new Date();
    steps[3] = { ...steps[3]!, status: "succeeded", finishedAt: t.toISOString() };
    await db.transaction(async (tx) => {
      await tx.update(deployment).set({ status: "superseded" }).where(and(eq(deployment.environmentId, dep.environmentId), eq(deployment.status, "live")));
      await tx.update(deployment).set({ status: "live", steps, finishedAt: t }).where(eq(deployment.id, dep.id));
    });
    await appendLog(target, { step: "switch_traffic", stream: "system", text: "Traffic switched to this version" });
    await closeLog(target);
  };
  void (async () => {
    for (;;) {
      const [next] = await db.select().from(deployment).where(and(eq(deployment.status, "queued"), isNotNull(deployment.repository))).limit(1);
      if (next) await pretendBuild(next); else await sleep(1000);
    }
  })();
}

// ---- Databases, buckets and backups (task 6.7). No Docker service and no job worker run here: the rows are made by the real routes, then settled the way the
// jobs would settle them, and the storage is an in-memory fake (`deps.garage`), so the Databases, Storage and Settings > Backups screens show every state.
// Restarting, changing memory, restoring and deleting a database would need Docker: their dry runs (the plan dialogs) work, confirming does not.
{
  class DevGarage implements GarageOps {
    private store = new Map<string, Map<string, number>>();
    private n = 0;
    files(bucketId: string) { if (!this.store.has(bucketId)) this.store.set(bucketId, new Map()); return this.store.get(bucketId)!; }
    async createBucket() { return `g${++this.n}`; }
    async configureBucket() { /* nothing to do */ }
    async createKey() { const accessKeyId = `GK${String(++this.n).padStart(24, "0")}`; return { accessKeyId, secret: "d".repeat(64) }; }
    async allowKey() { /* nothing to do */ }
    async deleteKey() { /* nothing to do */ }
    async setCors() { /* nothing to do */ }
    async usage(id: string) { return { objects: this.files(id).size, bytes: [...this.files(id).values()].reduce((a, b) => a + b, 0) }; }
    async deleteBucket(id: string) { this.files(id).clear(); }
    async platformCredentials() { return { accessKeyId: "GKplatform", secret: "p".repeat(64), region: "garage" }; }
    async listObjects(id: string, _alias: string, o: { prefix: string; cursor?: string; limit: number }) {
      const files = this.files(id);
      const keys = [...files.keys()].filter((k) => k.startsWith(o.prefix)).sort();
      const folders = [...new Set(keys.filter((k) => k.slice(o.prefix.length).includes("/")).map((k) => o.prefix + k.slice(o.prefix.length).split("/")[0] + "/"))];
      const direct = keys.filter((k) => !k.slice(o.prefix.length).includes("/") && (!o.cursor || k > o.cursor));
      const page = direct.slice(0, o.limit);
      return { folders: o.cursor ? [] : folders, objects: page.map((key) => ({ key, size: files.get(key)!, lastModified: new Date(Date.now() - (key.length % 9) * 3_600_000).toISOString() })), nextCursor: direct.length > o.limit ? page.at(-1)! : null };
    }
    async statObject(id: string, _alias: string, key: string) { return this.files(id).has(key) ? { size: this.files(id).get(key)!, lastModified: null } : null; }
    async deleteObject(id: string, _alias: string, key: string) { this.files(id).delete(key); }
  }
  const storage = new DevGarage();
  deps.garage = async () => storage;

  const service = async (project: { id: string }, body: Record<string, unknown>, settle: { status: string; reason?: string } | null) => {
    const s = (await call(routes.servicesCreate, { project: project.id }, body as RouteBody<typeof routes.servicesCreate>)) as { id: string };
    if (settle) await db.update(serviceTable).set({ status: settle.status, statusReason: settle.reason ?? null }).where(eq(serviceTable.id, s.id));
    return s;
  };
  const main = await service(tidewater, { kind: "postgres", name: "main" }, { status: "running" });
  await service(tidewater, { kind: "redis", name: "cache" }, { status: "running" });
  await service(tidewater, { kind: "postgres", name: "reports", version: "16", memoryMb: 512 }, { status: "failed", reason: "The image postgres:16 could not be pulled: no route to the registry." });
  await service(tidewater, { kind: "postgres", name: "staging" }, null); // stays `creating`: no worker runs
  await call(routes.servicesAttach, { project: tidewater.id, service: "main" }, { app: "web" });
  await call(routes.servicesAttach, { project: tidewater.id, service: "main" }, { app: "api", variable: "PG_URL" });
  await call(routes.servicesAttach, { project: tidewater.id, service: "cache" }, { app: "web" });

  const bucket = async (name: string, body: Record<string, unknown>) => {
    const b = (await call(routes.bucketsCreate, { project: tidewater.id }, { name, ...body } as RouteBody<typeof routes.bucketsCreate>)) as { id: string };
    await db.update(bucketTable).set({ status: "running", garageId: await storage.createBucket() }).where(eq(bucketTable.id, b.id));
    return b;
  };
  const uploads = await bucket("uploads", { maxSizeMb: 2048 });
  await bucket("media", { public: true });
  await bucket("empty", {});
  await call(routes.bucketsAttach, { project: tidewater.id, bucket: "uploads" }, { app: "web" });
  const uploadsGarageId = (await db.select().from(bucketTable).where(eq(bucketTable.id, uploads.id)))[0]!.garageId!;
  const kib = (n: number) => n * 1024;
  for (const [k, size] of [["README.txt", kib(2)], ["avatars/ana.png", kib(48)], ["avatars/ben.png", kib(61)], ["invoices/2026/01.pdf", kib(212)], ["invoices/2026/02.pdf", kib(198)], ["logo.svg", 900]] as const) storage.files(uploadsGarageId).set(k, size);
  for (let i = 0; i < 260; i++) storage.files(uploadsGarageId).set(`exports/report-${String(i).padStart(4, "0")}.csv`, kib(10 + i)); // a large listing: pages of 100
  const broken = await bucket("broken", {});
  await db.update(bucketTable).set({ status: "failed", statusReason: "The storage did not answer: its container could not be started." }).where(eq(bucketTable.id, broken.id));

  const bak = async (o: { target: string; serviceId?: string; kind?: string; status: string; ago: number; size?: number; remote?: string; remoteError?: string; error?: string; trigger?: string }) => {
    const started = new Date(Date.now() - o.ago);
    await db.insert(backupTable).values({
      id: newId(idPrefixes.backup), organisationId: org.id, kind: o.kind ?? "service", target: o.target, serviceId: o.serviceId ?? null, sourceVersion: "18", trigger: o.trigger ?? "schedule", status: o.status, startedAt: started,
      finishedAt: o.status === "running" ? null : new Date(started.getTime() + 4000), sizeBytes: o.size ?? null, localPath: o.status === "succeeded" ? `backups/service/${o.ago}.dump` : null,
      remoteStatus: o.remote ?? "none", remoteError: o.remoteError ?? null, error: o.error ?? null,
    });
  };
  const h = 3_600_000;
  await bak({ target: "tidewater/main", serviceId: main.id, status: "succeeded", ago: 5 * h, size: 38_400_000, remote: "uploaded" });
  await bak({ target: "tidewater/main", serviceId: main.id, status: "failed", ago: 29 * h, error: "pg_dump: error: connection to server failed: the database was restarting.", trigger: "manual" });
  await bak({ target: "tidewater/main", serviceId: main.id, status: "succeeded", ago: 53 * h, size: 37_900_000, remote: "failed", remoteError: "The off-server bucket answered 403: the access key may not write there." });
  await bak({ target: "tidewater/main", serviceId: main.id, status: "running", ago: 20_000, trigger: "manual" });
  await bak({ target: "platform", kind: "platform", status: "succeeded", ago: 5 * h, size: 2_600_000 });
  await call(routes.backupsSettingsUpdate, {}, { offServer: { endpoint: "http://127.0.0.1:1", region: "eu-central-1", bucket: "tidewater-backups", accessKeyId: "AKIAEXAMPLE", secretAccessKey: "not-a-real-secret", prefix: "nomad/" } } as RouteBody<typeof routes.backupsSettingsUpdate>);
}

await app.listen({ host: "127.0.0.1", port: PORT });
console.log(`\nDashboard dev server: ${BASE}\nSign in as ${OWNER_EMAIL} / ${OWNER_PASSWORD}\n`);
const stop = async () => { await app.close(); await fake?.close(); try { execFileSync("docker", ["rm", "-f", runtimeContainer]); execFileSync("docker", ["rmi", rollbackImage]); } catch { /* already gone */ } await pg.stop(); process.exit(0); };
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
