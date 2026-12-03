// A local server with made-up data, for working on the dashboard: `node apps/server/test/dashboard-dev.ts` from the repository
// root, after `pnpm --filter @nomad-deploy/dashboard build`. Then open http://127.0.0.1:3000 and sign in with the test owner below.
// Or run `pnpm --filter @nomad-deploy/dashboard dev` beside it for a reloading dashboard on http://127.0.0.1:5173.
//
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
import { and, eq } from "drizzle-orm";
import type { DeploymentStepName } from "@nomad-deploy/schema/entities/deployment";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { fillPath, type Route, type RouteBody } from "@nomad-deploy/schema/routes/define";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { hashPassword } from "../src/auth/password.ts";
import { createSession } from "../src/auth/sessions.ts";
import { createDb, migrateDb } from "../src/db/client.ts";
import { uploadPath } from "../src/build/upload.ts";
import { deployment, environment, sourceUpload, token } from "../src/db/schema.ts";
import { containerName } from "../src/deploy/names.ts";
import { dirname } from "node:path";
import { diagnose } from "../src/deploy/diagnose.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import type { Deps } from "../src/http/deps.ts";
import { createServer } from "../src/http/server.ts";
import { appendLog, closeLog, type LogStep } from "../src/logs/store.ts";
import { seedOrganisation, seedServer, seedUser } from "./db.ts";

// Test values for this throwaway server only.
const OWNER_EMAIL = process.env.ND_DEV_EMAIL ?? "owner@example.test";
const OWNER_PASSWORD = "dashboard-dev-password";
const PORT = Number(process.env.ND_DEV_PORT ?? 3000);
const BASE = `http://127.0.0.1:${PORT}`;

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

await app.listen({ host: "127.0.0.1", port: PORT });
console.log(`\nDashboard dev server: ${BASE}\nSign in as ${OWNER_EMAIL} / ${OWNER_PASSWORD}\n`);
const stop = async () => { await app.close(); try { execFileSync("docker", ["rm", "-f", runtimeContainer]); execFileSync("docker", ["rmi", rollbackImage]); } catch { /* already gone */ } await pg.stop(); process.exit(0); };
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
