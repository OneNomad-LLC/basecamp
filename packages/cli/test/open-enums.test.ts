import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@nomad-deploy/schema/brand";
import { idPrefixes, newId } from "@nomad-deploy/schema/ids";
import { createClient } from "@nomad-deploy/sdk/client";
import { isNomadApiError } from "@nomad-deploy/sdk/errors";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// C1: a server that has grown a value this client has never heard of must not break the client. The fake server below
// answers the way a newer server could: an error code, a deployment status, a failure kind and a step name that are not in the lists.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}openenumtesttokenxxxxxxxxxx1`;
const org = newId(idPrefixes.organisation);
const stamp = "2026-01-01T00:00:00.000Z";
const project = { id: newId(idPrefixes.project), organisationId: org, name: "Site", slug: "site", createdAt: stamp, apps: [] };
const app = {
  id: newId(idPrefixes.app), organisationId: org, projectId: project.id, serverId: newId(idPrefixes.server), name: "Web", slug: "web",
  source: { type: "upload" }, buildSettings: { builder: "auto", rootDirectory: ".", installCommand: null, buildCommand: null, startCommand: null },
  port: 3000, healthCheckPath: "/", cpuLimit: 1, memoryLimitMb: 512, url: null, rollbackVersionsKept: 10, createdAt: stamp,
};
const steps = [
  { name: "teleport", status: "warming", startedAt: null, finishedAt: null },
  { name: "build", status: "succeeded", startedAt: stamp, finishedAt: stamp },
];
const deployment = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id, organisationId: org, appId: app.id, environmentId: newId(idPrefixes.environment), environmentKind: "production", ref: newId(idPrefixes.sourceUpload), image: null, status,
  url: null, rolledBackFrom: null, steps, failure: null, createdBy: { type: "user", userId: newId(idPrefixes.user), label: null },
  createdAt: stamp, startedAt: null, finishedAt: null, ...over,
});
const failure = {
  step: "teleport", kind: "gremlins_in_the_wires", reason: "Gremlins got into the wires.", lastLines: ["zap"], nextAction: "Evict the gremlins.", command: null, servingDeploymentId: null,
};

async function server(handler: Parameters<typeof startFakeServer>[0]) {
  const s = await startFakeServer(handler);
  closers.push(s.close);
  return s;
}
const cli = (url: string, argv: string[]) => runCli(argv, { env: { ND_SERVER: url, ND_TOKEN: TOKEN, ND_PROJECT: "site" } });

describe("an error code this client does not know", () => {
  const body = { code: "quota_exceeded", message: "Your plan allows 3 apps.", hint: "Upgrade the plan or delete an app.", status: 402 };

  it("reaches the SDK caller as an API error with the code, message and hint", async () => {
    const s = await server((_req, res) => sendJson(res, 402, body));
    const client = createClient({ baseUrl: s.url, token: TOKEN });
    const e = await client.projectsList().catch((x: unknown) => x);
    expect(isNomadApiError(e)).toBe(true);
    if (!isNomadApiError(e)) return;
    expect(e.code).toBe("quota_exceeded");
    expect(e.hint).toBe(body.hint);
    expect(e.status).toBe(402);
  });

  it.each([
    [402, exitCodes.validation],
    [401, exitCodes.notSignedIn],
    [403, exitCodes.forbidden],
    [404, exitCodes.notFound],
    [409, exitCodes.conflict],
    [429, exitCodes.rateLimited],
    [503, exitCodes.unexpected],
  ])("makes the CLI print the server's words and exit by the HTTP status (%i)", async (status, exit) => {
    const s = await server((_req, res) => sendJson(res, status, { ...body, status }));
    const r = await cli(s.url, ["projects", "list"]);
    expect(r.stderr).toContain("Your plan allows 3 apps.");
    expect(r.stderr).toContain("Upgrade the plan or delete an app.");
    expect(r.code).toBe(exit);
  });
});

describe("a deployment with values this client does not know", () => {
  const id = newId(idPrefixes.deployment);
  const handler = (status: string, failed = false): Parameters<typeof startFakeServer>[0] => (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path.endsWith("/deployments")) return sendJson(res, 200, { items: [deployment(id, status)], nextCursor: null });
    if (path.endsWith("/apps/web")) return sendJson(res, 200, app);
    if (path.endsWith("/apps")) return sendJson(res, 200, { items: [app], nextCursor: null });
    if (path === `/v1/deployments/${id}`) return sendJson(res, 200, deployment(id, status, failed ? { failure } : {}));
    sendJson(res, 404, { code: "not_found", message: "no", hint: "no", status: 404 });
  };

  it("is returned by the SDK as it came, whatever the status, kind or step", async () => {
    const s = await server(handler("hibernating", true));
    const client = createClient({ baseUrl: s.url, token: TOKEN });
    const d = await client.deploymentsGet({ params: { deployment: id as never } });
    expect(d.status).toBe("hibernating");
    expect(d.steps[0]).toMatchObject({ name: "teleport", status: "warming" });
    expect(d.failure).toMatchObject({ step: "teleport", kind: "gremlins_in_the_wires" });
  });

  it("is shown as it is in a list", async () => {
    const s = await server(handler("hibernating"));
    const r = await cli(s.url, ["deployments", "list", "web"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hibernating");
  });

  it("is shown as it is by `deployments get`, with the unknown step and kind", async () => {
    const s = await server(handler("hibernating", true));
    const r = await cli(s.url, ["deployments", "get", id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("hibernating");
    expect(r.stdout).toContain("teleport");
    expect(r.stdout).toContain("gremlins_in_the_wires");
  });

  it("is a failed deploy, naming the status, when it is the final status after `nd deploy`", async () => {
    const s = await server((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "POST" && path.endsWith("/uploads")) return sendJson(res, 201, { id: newId(idPrefixes.sourceUpload), organisationId: org, appId: app.id, sizeBytes: 1, fileCount: 1, createdAt: stamp });
      if (req.method === "POST" && path.endsWith("/deployments")) return sendJson(res, 202, deployment(id, "queued"));
      if (path.endsWith("/logs/stream")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`event: end\ndata: ${JSON.stringify({ reason: "exploded" })}\n\n`); return; }
      return handler("hibernating")(req, res);
    });
    const dir = (await import("../src/testing.ts")).makeTempDir("nd-oe-");
    (await import("node:fs")).writeFileSync(`${dir}/index.html`, "hi");
    const r = await runCli(["deploy", dir, "--app", "web", "--prod", "--timeout", "30s"], { env: { ND_SERVER: s.url, ND_TOKEN: TOKEN, ND_PROJECT: "site" } });
    expect(r.code).toBe(exitCodes.operationFailed);
    expect(r.stderr).toContain("hibernating");
    expect(r.stderr).not.toContain("is live");
  });
});

describe("other response enums", () => {
  it("lets the SDK read a health answer, a scope and a log stream the client has never heard of", async () => {
    const s = await server((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/v1/health") return sendJson(res, 200, { status: "recovering", version: "9", checks: { database: "slow" } });
      if (path === "/v1/auth/me") return sendJson(res, 200, { user: { id: newId(idPrefixes.user), organisationId: org, email: "a@b.co", isOwner: true, twoFactorEnabled: false, createdAt: stamp }, organisation: { id: org, name: "Acme" }, token: { id: newId(idPrefixes.token), scopes: ["deploy", "teleport"] } });
      if (path.endsWith("/logs")) return sendJson(res, 200, { lines: [{ timestamp: stamp, stream: "audit", line: "x", step: null }] });
      sendJson(res, 404, { code: "not_found", message: "no", hint: "no", status: 404 });
    });
    const client = createClient({ baseUrl: s.url, token: TOKEN });
    expect((await client.healthGet()).status).toBe("recovering");
    expect((await client.authMe()).token?.scopes).toContain("teleport");
    expect((await client.deploymentsLogs({ params: { deployment: newId(idPrefixes.deployment) } })).lines[0]?.stream).toBe("audit");
  });
});
