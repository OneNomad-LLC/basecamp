import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { deploymentStepNames } from "@onenomad/schema/entities/deployment";
import type { ErrorDetailInput, RollbackReason } from "@onenomad/schema/error-details";
import { apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { diagnose, type DiagnoseFacts } from "../../../apps/server/src/deploy/diagnose.ts";
import { NomadTimeoutError } from "@onenomad/sdk/errors";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer, type Result } from "../src/testing.ts";

// `deployments`, `logs` and `rollback`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(closers.splice(0).map((c) => c()));
});

const nd = brand.cliCommand;
const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const org = newId(idPrefixes.organisation);
const NOW = new Date("2026-01-01T01:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const stamp = minutesAgo(600);

const prj = { id: newId(idPrefixes.project), organisationId: org, name: "My site", slug: "my-site", createdAt: stamp };
const appRow = (slug = "web") => ({
  id: newId(idPrefixes.app), organisationId: org, projectId: prj.id, serverId: newId(idPrefixes.server), name: slug, slug,
  source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp,
});
const appId = newId(idPrefixes.app);
const envId = newId(idPrefixes.environment);
const userId = newId(idPrefixes.user);

type StepState = "pending" | "running" | "succeeded" | "failed" | "skipped";
const stepsOf = (states: [StepState, StepState, StepState, StepState], ago = 10) =>
  deploymentStepNames.map((name, i) => {
    const status = states[i]!;
    const started = status === "pending" || status === "skipped" ? null : minutesAgo(ago);
    const finished = status === "succeeded" || status === "failed" ? new Date(Date.parse(started!) + (i + 1) * 1500).toISOString() : null;
    return { name, status, startedAt: started, finishedAt: finished };
  });
const dep = (over: Record<string, unknown> = {}) => ({
  id: newId(idPrefixes.deployment), organisationId: org, appId, environmentId: envId, environmentKind: "production", ref: "abc1234", commit: null, image: "nomad/app:img", status: "superseded",
  url: null, rolledBackFrom: null, envHash: null, steps: stepsOf(["succeeded", "succeeded", "succeeded", "succeeded"]), failure: null, createdBy: { type: "user", userId, label: null },
  createdAt: minutesAgo(10), startedAt: minutesAgo(10), finishedAt: minutesAgo(9), ...over,
});
const live = (over: Record<string, unknown> = {}) => dep({ status: "live", url: "https://web.example.test", createdAt: minutesAgo(5), ...over });
const failedDep = () => {
  const old = newId(idPrefixes.deployment);
  return dep({
    status: "failed", steps: stepsOf(["succeeded", "succeeded", "failed", "pending"]),
    failure: {
      step: "health_check", kind: "health_refused", reason: "The app started, but nothing answered on port 3000.", lastLines: ["Server listening on 8080", "GET / 200"],
      nextAction: "Make the app listen on the PORT environment variable, then run `camp deploy --prod`.", command: `${nd} logs web --deployment ${newId(idPrefixes.deployment)}`, servingDeploymentId: old, logsHidden: false,
    },
  });
};
const rollbackTarget = newId(idPrefixes.deployment);
const rollbackDep = (over: Record<string, unknown> = {}) =>
  live({ steps: stepsOf(["skipped", "succeeded", "succeeded", "succeeded"]), rolledBackFrom: rollbackTarget, ref: "def5678", ...over });
/** What the rollback route answers: the deployment and the settings note. */
const rolledBack = (over: Record<string, unknown> = {}) => ({ ...rollbackDep(), note: null, ...over });

const plan = (summary: string, warnings: string[] = []) => ({ dryRun: true, summary, wouldDo: [{ action: "start the old image", target: "my-site/web" }], warnings });

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
type Reply = [number, unknown] | ((req: IncomingMessage, res: ServerResponse, call: Call) => void);

/** A fake server answering `"METHOD /path"` from a table. Anything else is a 404 not_found. Every request is recorded. */
async function fake(table: Record<string, Reply>) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const reply = table[`${call.method} ${call.path}`] ?? [404, apiError("not_found")];
    if (typeof reply === "function") return reply(req, res, call);
    sendJson(res, reply[0], reply[1]);
  });
  closers.push(s.close);
  const cli = (
    argv: string[],
    options: { env?: Record<string, string | undefined>; tty?: boolean; stdin?: PassThrough; signal?: AbortSignal } = {},
  ): Promise<Result> =>
    runCli(argv, {
      env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, CAMP_PROJECT: "my-site", ...options.env },
      now: () => NOW,
      ...(options.tty !== undefined && { tty: options.tty }),
      ...(options.stdin && { stdin: options.stdin }),
      ...(options.signal && { signal: options.signal }),
    });
  return { cli, calls, url: s.url };
}

const page = (items: unknown[], nextCursor: string | null = null): Reply => [200, { items, nextCursor }];
const failure = (e: ReturnType<typeof apiError>): Reply => [e.status, e];
const asked = (text: string) => { const p = new PassThrough(); p.end(text); return Object.assign(p, { isTTY: true }); };

const appPath = "/v1/projects/my-site/apps/web";
const sse = (res: ServerResponse, events: Array<[string, unknown]>) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [name, data] of events) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
};
const logLine = (second: number, line: string, stream: "stdout" | "stderr" | "system" = "stdout") => ({ timestamp: `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`, stream, line, step: null });
const log = (second: number, line: string, stream: "stdout" | "stderr" | "system" = "stdout"): [string, unknown] => ["log", logLine(second, line, stream)];

describe("deployments list", () => {
  const liveNow = live({ createdBy: { type: "user", userId: null, label: null } });
  const rolled = rollbackDep({ status: "superseded", url: null, createdBy: { type: "token", tokenId: newId(idPrefixes.token), userId, label: null }, createdAt: minutesAgo(60) });
  const old = dep({ createdAt: minutesAgo(3 * 24 * 60), createdBy: { type: "user", userId, label: null } });

  it("is a table with status, kind, age, who made it, ref and the address of the live one", async () => {
    const s = await fake({ [`GET ${appPath}/deployments`]: page([liveNow, rolled, old], "n1") });
    const r = await s.cli(["deployments", "list", "web"]);
    expect(r.code).toBe(0);
    const [head, ...rows] = r.stdout.trim().split("\n");
    expect(head).toMatch(/^ID\s+STATUS\s+KIND\s+AGE\s+BY\s+REF\s+URL$/);
    expect(rows[0]).toMatch(new RegExp(`^${liveNow.id}\\s+live \\(serving\\)\\s+build\\s+5m\\s+deleted user\\s+abc1234\\s+https://web.example.test$`));
    expect(rows[1]).toMatch(new RegExp(`superseded\\s+rollback to ${rollbackTarget}\\s+1h\\s+token tok_\\w+\\s+def5678\\s+-$`));
    expect(rows[2]).toMatch(/superseded\s+build\s+3d\s+usr_/);
    expect(r.stderr).toContain(`${nd} deployments list web --cursor n1`);
  });

  it("prints the API's items and cursor unchanged with --json", async () => {
    const s = await fake({ [`GET ${appPath}/deployments`]: page([liveNow, rolled], "n1") });
    const r = await s.cli(["deployments", "list", "web", "--json"]);
    expect(r.json()).toEqual({ items: [liveNow, rolled], nextCursor: "n1" });
  });

  it("says what to do when there are none, and in JSON an empty page", async () => {
    const s = await fake({ [`GET ${appPath}/deployments`]: page([]) });
    expect((await s.cli(["deployments", "list", "web"])).stdout).toContain(`${nd} deploy --prod`);
    expect((await s.cli(["deployments", "list", "web", "--json"])).json()).toEqual({ items: [], nextCursor: null });
  });

  it("passes --status, --limit and --cursor on, and --all follows the pages", async () => {
    const a = dep(), b = dep(), c = dep();
    const s = await fake({
      [`GET ${appPath}/deployments`]: (_req, res, { query }) =>
        sendJson(res, 200, query.get("cursor") === "p2" ? { items: [c], nextCursor: null } : query.get("cursor") === "p1" ? { items: [b], nextCursor: "p2" } : { items: [a], nextCursor: "p1" }),
    });
    const all = await s.cli(["deployments", "list", "web", "--all", "--limit", "1", "--status", "superseded", "--json"]);
    expect(all.json<{ items: Array<{ id: string }> }>().items.map((d) => d.id)).toEqual([a.id, b.id, c.id]);
    expect(s.calls.map((x) => [x.query.get("cursor"), x.query.get("limit"), x.query.get("status")])).toEqual([[null, "1", "superseded"], ["p1", "1", "superseded"], ["p2", "1", "superseded"]]);
    s.calls.length = 0;
    const one = await s.cli(["deployments", "list", "web", "--cursor", "p1", "--limit", "1", "--json"]);
    expect(one.json<{ nextCursor: string }>().nextCursor).toBe("p2");
    expect(s.calls[0]!.query.get("status")).toBeNull();
  });

  it("refuses a status or a limit that is not valid before asking the server", async () => {
    const s = await fake({});
    const status = await s.cli(["deployments", "list", "web", "--status", "broken"]);
    expect(status.code).toBe(exitCodes.usage);
    expect(status.stderr).toContain("queued, building, starting, checking, live, failed, superseded, cancelled");
    expect((await s.cli(["deployments", "list", "web", "--limit", "500"])).code).toBe(exitCodes.usage);
    expect(s.calls).toEqual([]);
  });

  it("takes the app as an argument or as --app, and refuses two different ones", async () => {
    const s = await fake({ [`GET ${appPath}/deployments`]: page([liveNow]) });
    expect((await s.cli(["deployments", "list", "--app", "web"])).code).toBe(0);
    expect((await s.cli(["deployments", "list", "web", "--app", "web"])).code).toBe(0);
    const two = await s.cli(["deployments", "list", "web", "--app", "api"]);
    expect(two.code).toBe(exitCodes.usage);
    expect(two.stderr).toContain("Two different apps");
  });

  it("uses the only app in the project when none is named, and lists the apps when there are several", async () => {
    // The app is passed on as its id, which the API accepts in place of the slug.
    const only = appRow("web");
    const s1 = await fake({ "GET /v1/projects/my-site/apps": page([only]), [`GET /v1/projects/my-site/apps/${only.id}/deployments`]: page([liveNow]) });
    const r1 = await s1.cli(["deployments", "list"]);
    expect(r1.code, r1.stderr).toBe(0);
    expect(r1.stderr).toContain("Using app web, the only one in this project");

    const s2 = await fake({ "GET /v1/projects/my-site/apps": page([appRow("web"), appRow("api")]) });
    const r2 = await s2.cli(["deployments", "list", "--json"]);
    expect(r2.code).toBe(exitCodes.usage);
    expect(r2.json<{ error: { message: string; detail: { apps: string[] } } }>().error.detail.apps).toEqual(["web", "api"]);
    const r3 = await s2.cli(["deployments", "list"]);
    expect(r3.stderr).toContain("more than one (web, api)");

    const s3 = await fake({ "GET /v1/projects/my-site/apps": page([]) });
    expect((await s3.cli(["deployments", "list"])).stderr).toContain(`${nd} apps create <name>`);
  });
});

describe("deployments get", () => {
  it("shows a live deployment: status, the four steps with their durations, address, creator and times", async () => {
    const d = live();
    const s = await fake({ [`GET /v1/deployments/${d.id}`]: [200, d] });
    const r = await s.cli(["deployments", "get", d.id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Deployment ${d.id}`);
    expect(r.stdout).toContain("status:   live (serving traffic)");
    expect(r.stdout).toContain("url:      https://web.example.test");
    expect(r.stdout).toContain(`by:       ${userId}`);
    expect(r.stdout).toContain("created:  " + minutesAgo(5) + " (5m ago)");
    expect(r.stdout).toMatch(/build\s+succeeded\s+2s/);
    expect(r.stdout).toMatch(/start_container\s+succeeded\s+3s/);
    expect(r.stdout).toMatch(/health_check\s+succeeded\s+5s/);
    expect(r.stdout).toMatch(/switch_traffic\s+succeeded\s+6s/);
    expect(r.stdout).not.toContain("Failed at");
    expect((await s.cli(["deployments", "get", d.id, "--json"])).json()).toEqual(d);
  });

  it("lays out the whole diagnosis of a failed deployment", async () => {
    const d = failedDep();
    const s = await fake({ [`GET /v1/deployments/${d.id}`]: [200, d] });
    const r = await s.cli(["deployments", "get", d.id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Failed at the "health_check" step (health_refused).');
    expect(r.stdout).toContain("reason:  The app started, but nothing answered on port 3000.");
    expect(r.stdout).toContain("    | Server listening on 8080");
    expect(r.stdout).toContain("    | GET / 200");
    expect(r.stdout).toContain("next:    Make the app listen on the PORT environment variable");
    expect(r.stdout).toContain(`run:     ${(d.failure as unknown as { command: string }).command}`);
    expect(r.stdout).toContain(`serving: ${(d.failure as unknown as { servingDeploymentId: string }).servingDeploymentId} is still serving traffic`);
    expect(r.stdout).toMatch(/health_check\s+failed/);
    expect(r.stdout).toMatch(/switch_traffic\s+pending\s+-/);
    expect((await s.cli(["deployments", "get", d.id, "--json"])).json()).toEqual(d);
  });

  it("shows a cancelled deployment and a failure with no command and nothing serving", async () => {
    const d = dep({
      status: "cancelled", steps: stepsOf(["running", "pending", "pending", "pending"]), finishedAt: minutesAgo(9),
      failure: { step: "build", kind: "cancelled", reason: "Cancelled by Ann.", lastLines: [], nextAction: "Nothing to fix.", command: null, servingDeploymentId: null, logsHidden: false },
    });
    const s = await fake({ [`GET /v1/deployments/${d.id}`]: [200, d] });
    const r = await s.cli(["deployments", "get", d.id]);
    expect(r.stdout).toContain("status:   cancelled");
    expect(r.stdout).toContain('Failed at the "build" step (cancelled).');
    expect(r.stdout).toContain("last lines: none");
    expect(r.stdout).not.toContain("run:");
    expect(r.stdout).toContain("no deployment is recorded as serving traffic");
    expect(r.stdout).toMatch(/build\s+running\s+10m 0s/);
  });

  it("marks a rollback, and prints a deleted token's creator without breaking", async () => {
    const d = rollbackDep({ createdBy: { type: "token", tokenId: null, userId: null, label: null } });
    const s = await fake({ [`GET /v1/deployments/${d.id}`]: [200, d] });
    const r = await s.cli(["deployments", "get", d.id]);
    expect(r.stdout).toContain(`kind:     rollback to ${rollbackTarget} (no build`);
    expect(r.stdout).toContain("by:       deleted token");
    expect(r.stdout).toMatch(/build\s+skipped\s+-/);
    const gone = dep({ createdBy: { type: "user", userId: null, label: null } });
    const s2 = await fake({ [`GET /v1/deployments/${gone.id}`]: [200, gone] });
    expect((await s2.cli(["deployments", "get", gone.id])).stdout).toContain("by:       deleted user");
  });

  it("is a usage error for an id that is not one, and exit 5 when there is no such deployment", async () => {
    const s = await fake({});
    const bad = await s.cli(["deployments", "get", "dpl_nope"]);
    expect(bad.code).toBe(exitCodes.usage);
    expect(s.calls).toEqual([]);
    const missing = await s.cli(["deployments", "get", newId(idPrefixes.deployment), "--json"]);
    expect(missing.code).toBe(exitCodes.notFound);
    expect(missing.json<{ error: { code: string } }>().error.code).toBe("not_found");
  });
});

describe("deployments cancel", () => {
  it("cancels one in progress and says where traffic stays", async () => {
    const serving = newId(idPrefixes.deployment);
    const d = dep({
      status: "cancelled", steps: stepsOf(["running", "pending", "pending", "pending"]),
      failure: { step: "build", kind: "cancelled", reason: "Cancelled.", lastLines: [], nextAction: "Nothing to fix.", command: null, servingDeploymentId: serving, logsHidden: false },
    });
    const s = await fake({ [`POST /v1/deployments/${d.id}/cancel`]: [200, d] });
    const r = await s.cli(["deployments", "cancel", d.id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Cancelled deployment ${d.id} (cancelled).`);
    expect(r.stdout).toContain(`Traffic stays on deployment ${serving}.`);
    expect(s.calls[0]!.query.get("dryRun")).toBeNull();
    expect((await s.cli(["deployments", "cancel", d.id, "--json"])).json()).toEqual(d);
  });

  it("--dry-run prints the plan and cancels nothing", async () => {
    const id = newId(idPrefixes.deployment);
    const s = await fake({ [`POST /v1/deployments/${id}/cancel`]: [200, plan("Would cancel deployment.")] });
    const r = await s.cli(["deployments", "cancel", id, "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run: nothing was changed.");
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
  });

  it("shows the server's conflict and the state when the deployment has already ended", async () => {
    const id = newId(idPrefixes.deployment);
    const conflict = apiError("conflict", { reason: "deployment_ended", status: "live" }, { message: `Deployment ${id} is live: only a queued, building or starting deployment can be cancelled.`, hint: `Roll back instead: \`${nd} rollback\`.` });
    const s = await fake({ [`POST /v1/deployments/${id}/cancel`]: failure(conflict) });
    const text = await s.cli(["deployments", "cancel", id]);
    expect(text.code).toBe(exitCodes.conflict);
    expect(text.stderr).toContain(conflict.message);
    expect(text.stderr).toContain(`next:  ${conflict.hint}`);
    const json = await s.cli(["deployments", "cancel", id, "--json"]);
    expect(json.json<{ error: { code: string; detail: { status: string } } }>().error).toMatchObject({ code: "conflict", detail: { status: "live" } });
  });
});

describe("deployments redeploy", () => {
  const earlier = live();
  const app = { ...appRow("web"), id: appId };
  const queued = dep({ status: "queued", ref: "upl_x", finishedAt: null, startedAt: null, url: null, steps: stepsOf(["pending", "pending", "pending", "pending"]) });
  const table = () => ({
    [`GET /v1/deployments/${earlier.id}`]: [200, earlier] as [number, unknown],
    [`GET /v1/projects/my-site/apps/${appId}`]: [200, app] as [number, unknown],
    [`POST /v1/projects/my-site/apps/${appId}/deployments`]: [202, queued] as [number, unknown],
  });

  it("asks the server to build the earlier deployment's source again, and with --no-wait says how to check on it", async () => {
    const s = await fake(table());
    const r = await s.cli(["deployments", "redeploy", earlier.id, "--no-wait", "--json"]);
    expect(r.code).toBe(0);
    expect(s.calls.find((c) => c.method === "POST")?.body).toEqual({ fromDeploymentId: earlier.id });
    expect(r.json()).toMatchObject({ deployment: { id: queued.id, status: "queued" }, redeployedFrom: earlier.id, next: { state: `${nd} deployments get ${queued.id}` } });
  });

  it("--dry-run prints the plan and creates nothing", async () => {
    const s = await fake({ ...table(), [`POST /v1/projects/my-site/apps/${appId}/deployments`]: [200, plan("Would build my-site/web from the source of an earlier deployment.")] });
    const r = await s.cli(["deployments", "redeploy", earlier.id, "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Would build my-site/web");
    expect(s.calls.find((c) => c.method === "POST")?.query.get("dryRun")).toBe("true");
  });

  it("shows the server's refusal when the source is gone: exit 11, with how to deploy the folder instead", async () => {
    const gone = apiError("conflict", { reason: "source_removed", deploymentId: earlier.id }, { message: `Deployment ${earlier.id} cannot be redeployed: its source was removed to save disk space.`, hint: `Deploy the folder again with \`${nd} deploy --prod\`.` });
    const s = await fake({ ...table(), [`POST /v1/projects/my-site/apps/${appId}/deployments`]: failure(gone) });
    const r = await s.cli(["deployments", "redeploy", earlier.id]);
    expect(r.code).toBe(exitCodes.conflict);
    expect(r.stderr).toContain("its source was removed");
    expect(r.stderr).toContain(`${nd} deploy --prod`);
  });
});

describe("logs", () => {
  const webApp = appRow("web");
const depId = newId(idPrefixes.deployment);

  it("prints a deployment's stored log with time and source, needs no project or app, and exits", async () => {
    const s = await fake({
      [`GET /v1/deployments/${depId}/logs`]: [200, { lines: [logLine(1, "Step 1/3 : FROM node"), logLine(2, "npm warn deprecated", "stderr"), logLine(3, "Build failed", "system")] }],
    });
    const r = await s.cli(["logs", "--deployment", depId], { env: { CAMP_PROJECT: undefined } });
    expect(r.code).toBe(0);
    expect(r.stdout.trimEnd().split("\n")).toEqual([
      "2026-01-01T00:00:01.000Z build       Step 1/3 : FROM node",
      "2026-01-01T00:00:02.000Z build:err   npm warn deprecated",
      "2026-01-01T00:00:03.000Z system      Build failed",
    ]);
    expect(s.calls.map((c) => c.path)).toEqual([`/v1/deployments/${depId}/logs`]);
    expect(s.calls[0]!.query.get("tail")).toBe("200");
    expect(s.calls[0]!.query.get("since")).toBeNull();
  });

  it("C23: `logs <app> --deployment <id>` checks that the deployment is that app's, and says so when it is not", async () => {
    const other = appRow("api");
    const s = await fake({
      [`GET /v1/deployments/${depId}/logs`]: [200, { lines: [logLine(1, "one")] }],
      [`GET /v1/deployments/${depId}`]: [200, dep({ id: depId, appId: webApp.id })],
      "GET /v1/projects/my-site/apps/web": [200, webApp],
      "GET /v1/projects/my-site/apps/api": [200, other],
      "GET /v1/projects/my-site/apps/nothere": failure(apiError("not_found")),
    });
    expect((await s.cli(["logs", "web", "--deployment", depId])).code).toBe(0);
    expect((await s.cli(["logs", "--deployment", depId])).code).toBe(0); // no app named: nothing to check
    const wrong = await s.cli(["logs", "api", "--deployment", depId]);
    expect(wrong.code).toBe(exitCodes.usage);
    expect(wrong.stderr).toContain(`Deployment ${depId} does not belong to app api`);
    expect(wrong.stderr).toContain(`${nd} logs --deployment ${depId}`);
    expect(wrong.stdout).toBe("");
    expect((await s.cli(["logs", "api", "--deployment", depId, "--follow"])).code).toBe(exitCodes.usage);
    expect((await s.cli(["logs", "nothere", "--deployment", depId])).code).toBe(exitCodes.notFound);
  });

  it("--raw prints only the lines, and JSON is one object per line with a final end event", async () => {
    const s = await fake({
      [`GET /v1/deployments/${depId}/logs`]: [200, { lines: [logLine(1, "one"), logLine(2, "two", "stderr")] }],
      [`GET /v1/deployments/${depId}`]: [200, dep({ id: depId, appId: webApp.id })],
      "GET /v1/projects/my-site/apps/web": [200, webApp],
    });
    expect((await s.cli(["logs", "web", "--deployment", depId, "--raw"])).stdout).toBe("one\ntwo\n");
    const json = await s.cli(["logs", "--deployment", depId, "--json"]);
    expect(json.stderr).toBe("");
    expect(json.lines()).toEqual([
      { event: "log", data: logLine(1, "one") },
      { event: "log", data: logLine(2, "two", "stderr") },
      { event: "end", data: { reason: "finished", ok: true } },
    ]);
    // --raw changes nothing in JSON
    expect((await s.cli(["logs", "--deployment", depId, "--json", "--raw"])).lines()).toHaveLength(3);
  });

  it("sends --tail and --since (a duration is turned into a timestamp), and says when the window is full", async () => {
    const s = await fake({ [`GET /v1/deployments/${depId}/logs`]: [200, { lines: [logLine(1, "a"), logLine(2, "b")] }] });
    const r = await s.cli(["logs", "--deployment", depId, "--tail", "2", "--since", "10m"]);
    expect(s.calls[0]!.query.get("tail")).toBe("2");
    expect(s.calls[0]!.query.get("since")).toBe(minutesAgo(10));
    expect(r.stderr).toContain("Showing the last 2 lines.");
    expect(r.stderr).toContain(`${nd} logs --deployment ${depId} --follow`);
    await s.cli(["logs", "--deployment", depId, "--since", "2026-01-01T00:30:00Z"]);
    expect(s.calls[1]!.query.get("since")).toBe("2026-01-01T00:30:00.000Z");
    for (const bad of [["--tail", "0"], ["--tail", "5000"], ["--since", "yesterday"], ["--since", "10"]]) {
      const r2 = await s.cli(["logs", "--deployment", depId, ...bad]);
      expect(r2.code, bad.join(" ")).toBe(exitCodes.usage);
    }
  });

  it("without --deployment reads the running app's log, named or the only app", async () => {
    const only = appRow("web");
    const s = await fake({
      [`GET ${appPath}/logs`]: [200, { lines: [logLine(5, "listening on 3000")] }],
      "GET /v1/projects/my-site/apps": page([only]),
      [`GET /v1/projects/my-site/apps/${only.id}/logs`]: [200, { lines: [logLine(6, "ready")] }],
    });
    const named = await s.cli(["logs", "web"]);
    expect(named.stdout).toBe("2026-01-01T00:00:05.000Z runtime     listening on 3000\n");
    const implied = await s.cli(["logs"]);
    expect(implied.stdout).toContain("runtime     ready");
    expect(implied.stderr).toContain("Using app web");
  });

  it("shows the server's 409 and its hint when nothing is running, as JSON too", async () => {
    const none = apiError("conflict", { reason: "no_running_version" }, { message: "This app has no running version to read logs from.", hint: `Deploy it first, or read the log of a failed deployment with \`${nd} logs --deployment <id>\`.` });
    const s = await fake({ [`GET ${appPath}/logs`]: failure(none), [`GET ${appPath}/logs/stream`]: failure(none) });
    for (const argv of [["logs", "web"], ["logs", "web", "--follow"]]) {
      const r = await s.cli(argv);
      expect(r.code, argv.join(" ")).toBe(exitCodes.conflict);
      expect(r.stderr).toContain(none.message);
      expect(r.stderr).toContain(`next:  ${none.hint}`);
      const j = await s.cli([...argv, "--json"]);
      expect(j.json<{ error: { detail: { reason: string } } }>().error.detail.reason).toBe("no_running_version");
    }
  });

  it("follows a deployment to its end event: exit 0 when it finished, 7 when it failed or was cancelled", async () => {
    for (const [reason, code] of [["finished", 0], ["failed", 7], ["cancelled", 7]] as const) {
      const s = await fake({ [`GET /v1/deployments/${depId}/logs/stream`]: (_q, res) => { sse(res, [log(1, "building"), log(2, "done", "system"), ["end", { reason }]]); res.end(); } });
      const r = await s.cli(["logs", "--deployment", depId, "--follow"]);
      expect(r.code, reason).toBe(code);
      expect(r.stdout).toContain("build       building");
      expect(s.calls[0]!.query.get("since")).toBeNull();
      const j = await s.cli(["logs", "--deployment", depId, "--follow", "--json"]);
      expect(j.code, reason).toBe(code);
      const events = j.lines<{ event: string; data: unknown }>();
      expect(events.at(-1)).toEqual({ event: "end", data: { reason, ok: reason === "finished" } });
      expect(events.filter((e) => e.event === "log")).toHaveLength(2);
    }
  });

  it("follows with --since and --tail: recent lines first, then the stream from the last one, without repeating it", async () => {
    const s = await fake({
      [`GET /v1/deployments/${depId}/logs`]: [200, { lines: [logLine(1, "a"), logLine(2, "b")] }],
      [`GET /v1/deployments/${depId}/logs/stream`]: (_q, res) => { sse(res, [log(2, "b"), log(3, "c"), ["end", { reason: "finished" }]]); res.end(); },
    });
    const r = await s.cli(["logs", "--deployment", depId, "--follow", "--tail", "2", "--raw"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("a\nb\nc\n");
    expect(s.calls[1]!.query.get("since")).toBe(logLine(2, "b").timestamp);
    await s.cli(["logs", "--deployment", depId, "--follow", "--since", "5m"]);
    expect(s.calls.at(-1)!.query.get("since")).toBe(minutesAgo(5));
  });

  it("reconnects a dropped stream from the last timestamp seen and drops the repeated line", async () => {
    let n = 0;
    const s = await fake({
      [`GET /v1/deployments/${depId}/logs/stream`]: (_q, res, { query }) => {
        n++;
        if (n === 1) {
          sse(res, [log(1, "one"), log(2, "two"), log(2, "two")]); // two identical lines in the same millisecond
          setTimeout(() => res.destroy(), 20);
        } else if (n === 2) {
          expect(query.get("since")).toBe(logLine(2, "two").timestamp);
          sse(res, [log(2, "two"), log(2, "two"), log(2, "also at the same time"), log(3, "three")]); // the repeats, then new lines
          res.end(); // a clean close with no end event is a drop too
        } else {
          sse(res, [log(3, "three"), log(4, "four"), ["end", { reason: "finished" }]]);
          res.end();
        }
      },
    });
    const r = await s.cli(["logs", "--deployment", depId, "--follow", "--raw"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("one\ntwo\ntwo\nalso at the same time\nthree\nfour\n");
    expect(r.stderr).toContain("Reconnecting (1 of 5)");
    expect(s.calls.map((c) => c.query.get("since"))).toEqual([null, logLine(2, "two").timestamp, logLine(3, "three").timestamp]);
    const lines = (await (async () => { n = 0; return s.cli(["logs", "--deployment", depId, "--follow", "--json"]); })()).lines<{ event: string }>();
    expect(lines.filter((e) => e.event === "log")).toHaveLength(6);
    expect(lines.filter((e) => e.event === "end")).toHaveLength(1);
  });

  it("gives up after five reconnects in a row and says how to continue", async () => {
    const s = await fake({ [`GET /v1/deployments/${depId}/logs/stream`]: (_q, res) => { sse(res, [log(1, "only line")]); setTimeout(() => res.destroy(), 10); } });
    const r = await s.cli(["logs", "--deployment", depId, "--follow"]);
    expect(r.code).toBe(exitCodes.operationFailed);
    expect(r.stdout.match(/only line/g)).toHaveLength(1);
    expect(r.stderr).toContain("dropped 5 times");
    expect(r.stderr).toContain("--since 2026-01-01T00:00:01.000Z");
    expect(s.calls).toHaveLength(6);
  });

  it("C14: a stream the server closes because access was withdrawn stops the follow and says so, with no reconnect (exit 4)", async () => {
    for (const argv of [["logs", "--deployment", depId, "--follow"], ["logs", "web", "--follow"]]) {
      const revoke: Reply = (_q, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": connected\n\n"); res.write(`event: log\ndata: ${JSON.stringify(logLine(1, "last line"))}\n\n`); res.write(": access revoked\n\n"); res.end(); };
      const s = await fake({ [`GET /v1/deployments/${depId}/logs/stream`]: revoke, [`GET ${appPath}/logs/stream`]: revoke });
      const r = await s.cli(argv);
      expect(r.code, argv.join(" ")).toBe(exitCodes.forbidden);
      expect(r.stderr).toMatch(/access_lost/);
      expect(r.stderr).toMatch(/withdrawn/);
      expect(r.stderr).toContain(`${nd} whoami`);
      expect(r.stderr).not.toContain("Reconnecting");
      expect(s.calls).toHaveLength(1);
      const j = await s.cli([...argv, "--json"]);
      expect(j.lines<{ event: string; data: { error?: { code: string } } }>().at(-1)).toMatchObject({ event: "end", data: { ok: false, error: { code: "access_lost" } } });
    }
  });

  it("C14: if the closing comment never arrives (a proxy ate it), the reconnect is refused with 401 and the follow stops there, not for ever", async () => {
    let n = 0;
    const s = await fake({
      [`GET ${appPath}/logs/stream`]: (_q, res) => {
        n++;
        if (n === 1) { sse(res, [log(1, "line")]); res.end(); } else { const e = apiError("token_invalid"); sendJson(res, e.status, e); }
      },
    });
    const r = await s.cli(["logs", "web", "--follow"]);
    expect(r.code).toBe(exitCodes.notSignedIn);
    expect(s.calls).toHaveLength(2);
  });

  it("C14: a stream that closes with no end and no comment is still a drop that is reopened (the existing reconnect)", async () => {
    let n = 0;
    const s = await fake({ [`GET ${appPath}/logs/stream`]: (_q, res) => { n++; sse(res, n === 1 ? [] : [log(1, "back"), ["end", { reason: "finished" }]]); res.end(); } });
    const r = await s.cli(["logs", "web", "--follow", "--raw"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("back\n");
    expect(r.stderr).toContain("Reconnecting (1 of 5)");
  });

  it("does not retry a server that cannot be reached", async () => {
    const r = await runCli(["logs", "--deployment", depId, "--follow"], { env: { CAMP_SERVER: "http://127.0.0.1:1", CAMP_TOKEN: TOKEN } });
    expect(r.code).toBe(exitCodes.unreachable);
  });

  it("stops cleanly on Ctrl-C: exit 130, and in JSON the stream still ends", async () => {
    const abort = new AbortController();
    const s = await fake({ [`GET ${appPath}/logs/stream`]: (_q, res) => { sse(res, [log(1, "serving"), log(2, "GET /")]); setTimeout(() => abort.abort(), 50); } });
    const text = await s.cli(["logs", "web", "--follow"], { signal: abort.signal });
    expect(text.code).toBe(130);
    expect(text.stdout).toContain("runtime     GET /");

    const abort2 = new AbortController();
    const s2 = await fake({ [`GET ${appPath}/logs/stream`]: (_q, res) => { sse(res, [log(1, "serving")]); setTimeout(() => abort2.abort(), 50); } });
    const json = await s2.cli(["logs", "web", "--follow", "--json"], { signal: abort2.signal });
    expect(json.code).toBe(130);
    expect(json.lines().at(-1)).toEqual({ event: "end", data: { reason: "cancelled", ok: false } });
  });

  it("ends a runtime follow with exit 0 when the app is replaced", async () => {
    const s = await fake({ [`GET ${appPath}/logs/stream`]: (_q, res) => { sse(res, [log(1, "bye"), ["end", { reason: "finished" }]]); res.end(); } });
    expect((await s.cli(["logs", "web", "--follow"])).code).toBe(0);
  });
});

describe("rollback", () => {
  const target = newId(idPrefixes.deployment);
  const summary = `Roll back to deployment ${target} (abc1234), which went live 2 hours ago, replacing dep_x.`;
  const unusable = (reason: RollbackReason, message: string, hint: string, extra: Record<string, string> = {}) =>
    failure(apiError("rollback_target_unusable", { reason, ...extra }, { message, hint }));

  it("prints the deployment now live with its ref and address, and the API's deployment in JSON", async () => {
    const d = rolledBack();
    const s = await fake({ [`POST ${appPath}/rollback`]: [200, d] });
    const r = await s.cli(["rollback", "web"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Rolled back: deployment ${d.id} is live now.`);
    expect(r.stdout).toContain("ref: def5678");
    expect(r.stdout).toContain("url: https://web.example.test");
    expect(r.stdout).toContain(`${nd} deployments get ${d.id}`);
    expect(s.calls[0]!.body).toEqual({});
    const json = await s.cli(["rollback", "web", "--json"]);
    expect(json.json()).toEqual(d);
  });

  it("prints the server's note about saved settings, and carries it in JSON; with no note it prints none", async () => {
    const note = "This version runs with the settings it was deployed with: port 3000 (saved: 4000). A rollback restores a version, not its settings, so the next deploy uses the saved ones.";
    const s = await fake({ [`POST ${appPath}/rollback`]: [200, rolledBack({ note })] });
    const text = await s.cli(["rollback", "web"]);
    expect(text.stdout).toContain(`Note: ${note}`);
    expect((await s.cli(["rollback", "web", "--json"])).json()).toMatchObject({ note });
    const plain = await (await fake({ [`POST ${appPath}/rollback`]: [200, rolledBack()] })).cli(["rollback", "web"]);
    expect(plain.stdout).not.toContain("Note:");
  });

  it("C19: with no terminal or with --json and no app named, no link, it is a usage error that lists the apps and changes nothing", async () => {
    const [a, b] = [appRow("web"), appRow("api")];
    for (const apps of [[a], [a, b]]) {
      const s = await fake({ "GET /v1/projects/my-site/apps": page(apps), [`POST /v1/projects/my-site/apps/${a.id}/rollback`]: [200, rolledBack()] });
      for (const argv of [["rollback"], ["rollback", "--json"], ["rollback", "--yes", "--dry-run"]]) {
        const r = await s.cli(argv);
        expect(r.code, `${apps.length} apps: ${argv.join(" ")}`).toBe(exitCodes.usage);
        expect(r.stderr + r.stdout).toContain(apps.map((x) => x.slug).join(", "));
        expect(r.stderr + r.stdout).toMatch(/does not guess/);
      }
      expect(s.calls.filter((c) => c.method === "POST")).toEqual([]);
    }
  });

  it("C19: a folder link or a named app proceeds with no terminal; at a terminal the only app is still used, and it says so", async () => {
    const only = appRow("web");
    const s = await fake({ "GET /v1/projects/my-site/apps": page([only]), [`POST /v1/projects/my-site/apps/${only.id}/rollback`]: [200, rolledBack()], [`POST ${appPath}/rollback`]: [200, rolledBack()], [`POST /v1/projects/${prj.id}/apps/${only.id}/rollback`]: [200, rolledBack()] });
    const dir = makeTempDir("nd-link-");
    mkdirSync(join(dir, ".camp"));
    writeFileSync(join(dir, ".camp", "link.json"), JSON.stringify({ version: 1, server: s.url, project: prj.id, projectSlug: "my-site", app: only.id, appSlug: "web" }));
    const linked = await runCli(["rollback", "--json"], { cwd: dir, env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN, CAMP_PROJECT: "my-site" } });
    expect(linked.code, linked.stderr).toBe(0);
    expect((await s.cli(["rollback", "web", "--json"])).code).toBe(0);
    const terminal = await s.cli(["rollback", "--yes"], { tty: true, stdin: asked("") });
    expect(terminal.code, terminal.stderr).toBe(0);
    expect(terminal.stderr).toContain("Using app web, the only one in this project");
  });

  it("sends --to, and uses the only app when none is named (at a terminal)", async () => {
    const only = appRow("web");
    const d = rolledBack();
    const s = await fake({ "GET /v1/projects/my-site/apps": page([only]), [`POST /v1/projects/my-site/apps/${only.id}/rollback`]: [200, d] });
    const r = await s.cli(["rollback", "--to", target, "--yes"], { tty: true, stdin: asked("") });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls.at(-1)!.body).toEqual({ deploymentId: target });
    expect(r.stderr).toContain("Using app web");
    const bad = await s.cli(["rollback", "web", "--to", "dep_bad"]);
    expect(bad.code).toBe(exitCodes.usage);
  });

  it("--dry-run prints the plan and rolls nothing back, even with a terminal", async () => {
    const s = await fake({ [`POST ${appPath}/rollback`]: [200, plan(summary, ["Nothing is live now."])] });
    const r = await s.cli(["rollback", "web", "--dry-run"], { tty: true });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Dry run: nothing was changed.");
    expect(r.stdout).toContain(summary);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect((await s.cli(["rollback", "web", "--dry-run", "--json"])).json()).toMatchObject({ dryRun: true, summary });
  });

  describe("asking first", () => {
    const table = (d = rolledBack()) => ({
      [`POST ${appPath}/rollback`]: ((_req, res, call) => (call.query.get("dryRun") === "true" ? sendJson(res, 200, plan(summary, ["1 deployment is still being built."])) : sendJson(res, 200, d))) as Reply,
    });
    const dryRuns = (s: { calls: Call[] }) => s.calls.filter((c) => c.query.get("dryRun") === "true").length;
    const real = (s: { calls: Call[] }) => s.calls.filter((c) => c.query.get("dryRun") !== "true").length;

    it("at a terminal shows the target's id, ref and age from the plan and goes ahead on yes", async () => {
      const s = await fake(table());
      const r = await s.cli(["rollback", "web"], { tty: true, stdin: asked("yes\n") });
      expect(r.code, r.stderr).toBe(0);
      expect(r.stderr).toContain(summary);
      expect(r.stderr).toContain("Warning: 1 deployment is still being built.");
      expect(r.stderr).toContain("Type yes to roll back:");
      expect([dryRuns(s), real(s)]).toEqual([1, 1]);
      expect(r.stdout).toContain("is live now.");
    });

    it("at a terminal does nothing on any other answer", async () => {
      const s = await fake(table());
      const r = await s.cli(["rollback", "web"], { tty: true, stdin: asked("no\n") });
      expect(r.code).toBe(exitCodes.usage);
      expect(r.stderr).toContain("nothing was rolled back");
      expect([dryRuns(s), real(s)]).toEqual([1, 0]);
    });

    it("at a terminal --yes does not ask and does not preview", async () => {
      const s = await fake(table());
      const r = await s.cli(["rollback", "web", "--yes"], { tty: true });
      expect(r.code).toBe(0);
      expect(r.stderr).not.toContain("Type yes");
      expect([dryRuns(s), real(s)]).toEqual([0, 1]);
    });

    it("with no terminal never asks and does not need --yes, in text or JSON", async () => {
      const s = await fake(table());
      const text = await s.cli(["rollback", "web"]);
      expect(text.code).toBe(0);
      expect(text.stderr).not.toContain("Type yes");
      const json = await s.cli(["rollback", "web", "--json"], { tty: true, stdin: asked("no\n") }); // a terminal, but JSON: a program is reading
      expect(json.code).toBe(0);
      expect([dryRuns(s), real(s)]).toEqual([0, 2]);
    });
  });

  it("shows the server's message and hint for every refusal, with the right exit code", async () => {
    const reasons: Array<[RollbackReason, Record<string, string>]> = [
      ["not_in_this_app", { deploymentId: target }], ["never_live", { deploymentId: target, status: "failed" }], ["image_removed", { deploymentId: target }],
      ["image_missing", { deploymentId: target }], ["no_previous", {}], ["no_environment", {}],
    ];
    for (const [reason, extra] of reasons) {
      const message = `message for ${reason}`;
      const hint = `Pick one from \`${nd} deployments list\`: ${reason}.`;
      const s = await fake({ [`POST ${appPath}/rollback`]: unusable(reason, message, hint, extra) });
      const r = await s.cli(["rollback", "web"]);
      expect(r.code, reason).toBe(exitCodes.operationFailed);
      expect(r.stderr, reason).toContain(`${message} (rollback_target_unusable)`);
      expect(r.stderr, reason).toContain(`next:  ${hint}`);
      const j = await s.cli(["rollback", "web", "--json"]);
      expect(j.json<{ error: { detail: { reason: string }; status: number } }>().error).toMatchObject({ detail: { reason, ...extra }, status: 409 });
    }
  });

  it("for a target that did not start shows the failure reason, last lines, next action and what still serves", async () => {
    const serving = newId(idPrefixes.deployment);
    const detail = {
      reason: "did_not_start", deploymentId: newId(idPrefixes.deployment), targetDeploymentId: target, servingDeploymentId: serving, step: "health_check", kind: "health_refused",
      failureReason: "The app started, but nothing answered on port 3000.", nextAction: "Make the app listen on PORT, then run `camp deploy --prod`.", command: null, lastLines: ["boot", "listening on 8080"],
    };
    const e = apiError("rollback_target_unusable", detail as ErrorDetailInput<"rollback_target_unusable">, { message: `Deployment ${target} did not start healthy, so traffic stays where it was (deployment ${serving}).`, hint: detail.nextAction });
    const s = await fake({ [`POST ${appPath}/rollback`]: failure(e) });
    const r = await s.cli(["rollback", "web"]);
    expect(r.code).toBe(exitCodes.operationFailed);
    expect(r.stderr).toContain(e.message);
    expect(r.stderr).toContain(`next:  ${detail.nextAction}`);
    expect(r.stderr).toContain(`Deployment ${target} did not start, so nothing changed.`);
    expect(r.stderr).toContain("reason:  The app started, but nothing answered on port 3000.");
    expect(r.stderr).toContain("    | listening on 8080");
    expect(r.stderr).toContain(`serving: ${serving} is still serving traffic`);
    const j = await s.cli(["rollback", "web", "--json"]);
    expect(j.stderr).toBe("");
    expect(j.json<{ error: { detail: typeof detail } }>().error.detail).toEqual(detail);
  });

  it("maps the conflicts to exit 11, and a rollback still running tells the reader not to retry and how to check", async () => {
    const running = newId(idPrefixes.deployment);
    const cases: Array<[string, ReturnType<typeof apiError>]> = [
      ["already live", apiError("conflict", { reason: "already_live", deploymentId: target, liveDeploymentId: target }, { message: `Deployment ${target} is the one live now.`, hint: `There is nothing to roll back to. Pick another from \`${nd} deployments list\`.` })],
      ["superseded", apiError("conflict", { reason: "rollback_not_switched", deploymentId: running, status: "superseded", targetDeploymentId: target }, { message: "A newer deployment went live while this rollback was starting, so it was not switched in.", hint: `Look at \`${nd} deployments list\` to see what is live now.` })],
      ["still running", apiError("conflict", { reason: "rollback_running", deploymentId: running, status: "checking", targetDeploymentId: target }, { message: `The rollback is still running (deployment ${running} is checking) after 90 seconds.`, hint: `It carries on by itself and ends live or failed. Check it with \`${nd} deployments get ${running}\`. Do not start another rollback meanwhile.` })],
    ];
    for (const [name, e] of cases) {
      const s = await fake({ [`POST ${appPath}/rollback`]: failure(e) });
      const r = await s.cli(["rollback", "web"]);
      expect(r.code, name).toBe(exitCodes.conflict);
      expect(r.stderr, name).toContain(e.message);
      expect(r.stderr, name).toContain(`next:  ${e.hint}`);
    }
    const s = await fake({ [`POST ${appPath}/rollback`]: failure(cases[2]![1]) });
    const r = await s.cli(["rollback", "web"]);
    expect(r.stderr).toContain("Do not start another rollback meanwhile");
    expect(r.stderr).toContain(`${nd} deployments get ${running}`);
  });

  it("maps a missing scope to 4 and an unknown app to 5", async () => {
    const s = await fake({ [`POST ${appPath}/rollback`]: failure(apiError("missing_scope", { scope: "rollback" })) });
    const r = await s.cli(["rollback", "web"]);
    expect(r.code).toBe(exitCodes.forbidden);
    expect(r.stderr).toContain('"rollback" scope');
    expect((await s.cli(["rollback", "nothere"])).code).toBe(exitCodes.notFound);
  });

  it("asks the SDK to wait longer than the server's 90 seconds, then says the outcome is not known when it gives up", async () => {
    let asked: { timeoutMs?: number } | undefined;
    const client = {
      appsRollback: (o: { timeoutMs?: number }) => { asked = o; return Promise.reject(new NomadTimeoutError("http://x.test", o.timeoutMs ?? 0)); },
    };
    const r = await runCli(["rollback", "web"], { client, env: { CAMP_SERVER: "http://x.test", CAMP_TOKEN: TOKEN, CAMP_PROJECT: "my-site" } });
    expect(asked?.timeoutMs).toBe(120_000);
    expect(r.code).toBe(exitCodes.timedOut);
    expect(r.stderr).toContain("did not answer within 120 seconds");
    expect(r.stderr).toContain(`${nd} deployments list`);
  });

  it("stops waiting on Ctrl-C with exit 130", async () => {
    const abort = new AbortController();
    const s = await fake({ [`POST ${appPath}/rollback`]: () => { setTimeout(() => abort.abort(), 30); } });
    const r = await s.cli(["rollback", "web"], { signal: abort.signal });
    expect(r.code).toBe(130);
  });
});

describe("the commands the server prints", () => {
  const slug = "web";
  const serverDir = new URL("../../../apps/server/src/", import.meta.url);
  const sourceOf = (file: string) => readFileSync(new URL(file, serverDir), "utf8");
  const anId = () => newId(idPrefixes.deployment);

  // Facts that between them reach every place diagnose.ts prints a logs or deployments command.
  const base: DiagnoseFacts = { step: "health_check", deploymentId: anId(), appSlug: slug, port: 3000, memoryLimitMb: 512, lastLines: [], liveDeploymentId: anId() };
  const running = { exited: false, exitCode: null, oomKilled: false };
  const cases: DiagnoseFacts[] = [
    base,
    { ...base, container: running, check: { port: 3000, path: "/", saw: "refused" } },
    { ...base, container: running, check: { port: 3000, path: "/", saw: "timeout" }, lastLines: ["Compiling..."] },
    { ...base, container: running, check: { port: 3000, path: "/x", saw: { status: 500 } } },
    { ...base, container: { exited: true, exitCode: 0, oomKilled: false } },
    { ...base, container: { exited: true, exitCode: 1, oomKilled: false }, lastLines: ["Error: boom"] },
    { ...base, step: "start_container", lastLines: ["Error response from daemon: No such image: nomad/app:old"] },
    { ...base, step: "build", buildStep: "RUN npm ci", lastLines: ["npm ERR! something"], container: null },
    { ...base, step: "build", buildStep: "detect", lastLines: ["nothing recognisable"] },
  ];

  /** Every `camp logs|deployments|rollback ...` command the server can print, one per distinct text. */
  const printed = (): string[] => {
    const found = new Set<string>();
    const grab = (text: string, re: RegExp) => { for (const m of text.matchAll(re)) found.add(m[0].trim()); };
    const fromDiagnose = new RegExp(`${nd} (?:logs|deployments|rollback)[^\`&.]*?(?= &&|\`|\\.(?: |$)|$)`, "g");
    for (const facts of cases) {
      const d = diagnose(facts);
      for (const text of [d.nextAction, d.command ?? ""]) grab(text, fromDiagnose);
    }
    // The hints in rollback.ts and api/logs.ts are built inside functions that need a database and Docker, so read the
    // strings from the source. `${nd}` is the command name; `${...}` in a command is an id, `<id>` a placeholder.
    const fromSource = /(?:\$\{nd\}|\bnd) (?:logs|deployments|rollback)[^`"\\]*/g;
    for (const text of [sourceOf("deploy/rollback.ts"), sourceOf("api/logs.ts")]) {
      for (const m of text.matchAll(fromSource)) found.add(m[0].replace("${nd}", nd).trim());
    }
    return [...found];
  };
  // A command as the server prints it, with its placeholder replaced by an id a person would have.
  const concrete = (command: string) => command.replace(/\$\{[^}]*\}|<id>/g, anId());

  it("finds the command forms it is meant to test, so a new one cannot slip past", () => {
    const forms = new Set(printed().map((c) => c.replace(/dep_[0-9a-z]{26}|\$\{[^}]*\}|<id>/g, "<id>")));
    expect([...forms].sort()).toEqual([
      `${nd} deployments get <id>`,
      `${nd} deployments list`,
      `${nd} deployments list web`,
      `${nd} logs --deployment <id>`,
      `${nd} logs web --deployment <id>`,
    ]);
    // Every command the server source names is one of these, so a form for a command this test does not run is noticed.
    const heads = new Set<string>();
    for (const file of ["deploy/diagnose.ts", "deploy/rollback.ts", "api/logs.ts"]) {
      for (const m of sourceOf(file).matchAll(/(?:cmd\(|\$\{nd\} |`nd )"?(\w+)/g)) heads.add(m[1]!);
    }
    expect([...heads].sort()).toEqual(["apps", "deploy", "deployments", "github", "logs"]);
  });

  it("runs every printed command through the real CLI parser and each does what it says", async () => {
    const only = appRow(slug);
    const commands = printed();
    expect(commands.length).toBeGreaterThanOrEqual(5);
    for (const command of commands) {
      const argv = concrete(command).split(" ").slice(1); // drop `camp`
      const id = /dep_[0-9a-z]{26}/.exec(argv.join(" "))?.[0] ?? anId();
      const s = await fake({
        "GET /v1/projects": page([{ ...prj, apps: [] }]),
        [`GET /v1/projects/${prj.id}/apps`]: page([only]),
        [`GET /v1/projects/${prj.id}/apps/${slug}`]: [200, only],
        [`GET /v1/projects/${prj.id}/apps/${slug}/deployments`]: page([dep({ id, appId: only.id })]),
        [`GET /v1/projects/${prj.id}/apps/${only.id}/deployments`]: page([dep({ id, appId: only.id })]),
        [`GET /v1/deployments/${id}`]: [200, dep({ id, appId: only.id })],
        [`GET /v1/deployments/${id}/logs`]: [200, { lines: [logLine(1, "build output")] }],
      });
      const r = await runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, now: () => NOW });
      expect(r.code, `${command}
${r.stderr}`).toBe(0);
      if (argv[0] === "logs") expect(r.stdout, command).toContain("build output");
      else if (argv[1] === "get") expect(r.stdout, command).toContain(`Deployment ${id}`);
      else expect(r.stdout, command).toContain(id);
    }
  });

  it("accepts the other command strings the CLI itself prints: deployments cancel <id> and rollback", async () => {
    const id = anId();
    const s = await fake({ [`POST /v1/deployments/${id}/cancel`]: [200, dep({ id, status: "cancelled" })], [`POST ${appPath}/rollback`]: [200, rolledBack()] });
    expect((await s.cli(`deployments cancel ${id}`.split(" "))).code).toBe(0);
    expect((await s.cli(["rollback", "web", "--yes"])).code).toBe(0);
  });
});
