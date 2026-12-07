import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { mapError } from "../src/http/errors.ts";
import { createServer } from "../src/http/server.ts";
import { seedProject } from "./db.ts";
import { TEST_BASE_URL, withTestApp } from "./app.ts";

const fixtures = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

// Everything the fixture handlers log goes here, so the guards can be shown to shout.
const logLines: string[] = [];
const t = withTestApp({
  apiDir: fixtures("api"),
  config: { sseHeartbeatMs: 30 },
  logger: { level: "info", stream: { write: (line: string) => { logLines.push(line); } } },
});

beforeEach(async () => {
  await t.reset();
  logLines.length = 0;
});

const json = (res: { json: () => unknown }) => res.json() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("start-up", () => {
  it("loads a handler file from the api directory it is pointed at", async () => {
    expect(t.app.handledOperations.has("authMe")).toBe(true);
    expect(t.app.handledOperations.has("health")).toBe(false); // not in the fixture folder
  });

  it("refuses an api file with no default export", async () => {
    await expect(createServer(t.deps, { apiDir: fixtures("bad-api") })).rejects.toThrow(/export default/);
  });

  it("warns about routes with no handler", async () => {
    await createServer(t.deps, { apiDir: fixtures("api"), logger: { level: "warn", stream: { write: (l: string) => { logLines.push(l); } } } })
      .then((a) => a.close());
    expect(logLines.join("")).toMatch(/routes in the contract have no handler yet/);
  });
});

describe("errors", () => {
  it("answers an unknown route in the error model", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/nothing-here?x=1" });
    expect(res.statusCode).toBe(404);
    expect(json(res)).toMatchObject({ code: "not_found", status: 404 });
    expect(json(res).hint).toBeTruthy();
    expect(json(res).message).toContain("GET /v1/nothing-here");
  });

  it("sends an ApiException as its own error and status", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: { ...owner.headers, "x-case": "throw-api" } });
    expect(res.statusCode).toBe(409);
    expect(json(res)).toMatchObject({ code: "conflict", detail: { reason: "slug_taken", slug: "test" } });
  });

  it("hides the message and stack of anything else, and logs them with the request id", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: { ...owner.headers, "x-case": "throw-plain" } });
    expect(res.statusCode).toBe(500);
    expect(json(res).code).toBe("internal");
    expect(res.body).not.toMatch(/secret detail|key\.pem|\.ts:|at /);
    const logged = logLines.join("");
    expect(logged).toContain("secret detail");
    expect(logged).toContain(String(res.headers["x-request-id"]));
  });

  it("maps a zod error to validation_failed", () => {
    const error = z.string().safeParse(1).error!;
    expect(mapError(error)).toMatchObject({ code: "validation_failed", status: 400 });
  });

  it("maps unreadable JSON to validation_failed", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({
      method: "POST", url: "/v1/projects", payload: "{not json", headers: { ...owner.headers, "content-type": "application/json" },
    });
    expect(res.statusCode).toBe(400);
    expect(json(res).code).toBe("validation_failed");
  });

  it("lists every validation issue, with where it was", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({ method: "GET", url: "/v1/deployments/not-an-id/logs/stream?since=yesterday-ish", headers: owner.headers });
    expect(res.statusCode).toBe(400);
    const { code, detail } = json(res);
    expect(code).toBe("validation_failed");
    expect(detail.issues.map((i: { in: string }) => i.in).sort()).toEqual(["params", "query"]);
  });

  it("validates the body and says which field", async () => {
    const owner = await t.signedInOwner();
    const res = await t.call(routes.projectsCreate, { as: owner, body: {} as never });
    expect(res.statusCode).toBe(400);
    expect(json(res).detail.issues).toEqual([expect.objectContaining({ in: "body", path: "name" })]);
  });
});

describe("who is calling", () => {
  const me = (headers: Record<string, string>) => t.app.inject({ method: "GET", url: "/v1/auth/me", headers });

  it("refuses a request with no credential", async () => {
    const res = await me({});
    expect(res.statusCode).toBe(401);
    expect(json(res).code).toBe("auth_required");
  });

  it("reads a session cookie", async () => {
    const owner = await t.signedInOwner();
    const res = await me(owner.headers);
    expect(json(res)).toMatchObject({ kind: "session", userId: owner.userId });
  });

  it("reads a bearer token", async () => {
    const owner = await t.signedInOwner();
    const token = await t.tokenFor(owner);
    const res = await me(token.headers);
    expect(json(res)).toMatchObject({ kind: "token", userId: owner.userId });
  });

  it("uses the token when both are sent", async () => {
    const a = await t.signedInOwner();
    const b = await t.signedInOwner();
    const token = await t.tokenFor(b);
    const res = await me({ ...a.headers, ...token.headers });
    expect(json(res)).toMatchObject({ kind: "token", userId: b.userId });
  });

  it("treats an invalid credential as none, and does not fall back to the cookie behind a bad token", async () => {
    const owner = await t.signedInOwner();
    expect((await me({ cookie: "camp_session=garbage" })).statusCode).toBe(401);
    expect((await me({ authorization: "Bearer camp_garbage" })).statusCode).toBe(401);
    expect((await me({ authorization: "Bearer something-else" })).statusCode).toBe(401);
    expect((await me({ ...owner.headers, authorization: "Bearer camp_garbage" })).statusCode).toBe(401);
    // A13: a Bearer header without our token prefix is still the caller's credential, so the cookie does not rescue it either.
    expect((await me({ ...owner.headers, authorization: "Bearer something-else" })).statusCode).toBe(401);
  });
});

describe("authorisation", () => {
  it("lets the shell authorise routes that are not about one project", async () => {
    const owner = await t.signedInOwner();
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    // projectsCreate needs the owner: a plain member is refused by the shell before the handler runs.
    const res = await t.call(routes.projectsCreate, { as: member, body: { name: "My project" } });
    expect(res.statusCode).toBe(403);
    expect(json(res).code).toBe("forbidden");
  });

  it("runs the check the handler asks for", async () => {
    const owner = await t.signedInOwner();
    const outsider = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const insider = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    const project = await seedProject(t.db, owner.organisationId, { member: { userId: insider.userId, role: "viewer" } });
    for (const [who, status] of [[owner, 200], [insider, 200], [outsider, 404]] as const) {
      expect((await t.call(routes.projectsGet, { as: who, params: { project: project.id } })).statusCode).toBe(status);
    }
  });

  it("answers internal, and logs loudly, when a handler forgets to authorise", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({ method: "GET", url: "/v1/projects/prj_x", headers: { ...owner.headers, "x-case": "forget" } });
    expect(res.statusCode).toBe(500);
    expect(json(res).code).toBe("internal");
    expect(res.body).not.toContain("authorize");
    expect(logLines.join("")).toMatch(/BUG in the handler for projectsGet.*ctx\.authorize/);
  });
});

describe("dry run", () => {
  const patch = (headers: Record<string, string>, query: string) =>
    t.app.inject({ method: "PATCH", url: `/v1/projects/prj_x${query}`, payload: { name: "New name" }, headers });

  it("sends the plan with status 200", async () => {
    const owner = await t.signedInOwner();
    const res = await patch({ ...owner.headers, "x-case": "plans" }, "?dryRun=true");
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({
      dryRun: true, summary: "would rename", wouldDo: [{ action: "rename", target: "prj_x" }], warnings: ["careful"],
    });
  });

  it("gives handlers the flag on routes the shell authorises too", async () => {
    const owner = await t.signedInOwner();
    const res = await t.call(routes.projectsCreate, { as: owner, query: { dryRun: true }, body: { name: "My project" } });
    expect(res.statusCode).toBe(200);
    expect(json(res).dryRun).toBe(true);
    const real = await t.call(routes.projectsCreate, { as: owner, body: { name: "My project" } });
    expect(real.statusCode).toBe(201);
  });

  it("answers internal, and logs loudly, when a dry run did not return a plan", async () => {
    const owner = await t.signedInOwner();
    const res = await patch({ ...owner.headers, "x-case": "performs" }, "?dryRun=true");
    expect(res.statusCode).toBe(500);
    expect(json(res).code).toBe("internal");
    expect(logLines.join("")).toMatch(/dry run but the handler did not return ctx\.plan/);
  });

  it("answers internal when a plan comes back from a real request, or is invalid", async () => {
    const owner = await t.signedInOwner();
    expect((await patch({ ...owner.headers, "x-case": "plan-when-real" }, "")).statusCode).toBe(500);
    expect((await patch({ ...owner.headers, "x-case": "bad-plan" }, "?dryRun=true")).statusCode).toBe(500);
  });

  it("runs a real request normally", async () => {
    const owner = await t.signedInOwner();
    const res = await patch({ ...owner.headers, "x-case": "performs" }, "");
    expect(json(res)).toEqual({ performed: true });
  });
});

describe("cross-site protection", () => {
  const create = (headers: Record<string, string>) =>
    t.app.inject({ method: "POST", url: "/v1/projects", payload: { name: "My project" }, headers });

  it("refuses a state change from a cookie with no Origin or Referer", async () => {
    const owner = await t.signedInOwner();
    const res = await create({ cookie: owner.cookie });
    expect(res.statusCode).toBe(403);
    expect(json(res)).toMatchObject({ code: "forbidden", detail: { reason: "cross_site" } });
  });

  it("refuses another origin, and a Referer from another site", async () => {
    const owner = await t.signedInOwner();
    expect((await create({ cookie: owner.cookie, origin: "https://evil.example" })).statusCode).toBe(403);
    expect((await create({ cookie: owner.cookie, referer: "https://evil.example/page" })).statusCode).toBe(403);
    expect((await create({ cookie: owner.cookie, origin: "null" })).statusCode).toBe(403);
    // Origin wins over a friendly Referer.
    expect((await create({ cookie: owner.cookie, origin: "https://evil.example", referer: `${TEST_BASE_URL}/x` })).statusCode).toBe(403);
  });

  it("accepts the server's own Origin, or its Referer when there is no Origin", async () => {
    const owner = await t.signedInOwner();
    expect((await create({ cookie: owner.cookie, origin: TEST_BASE_URL })).statusCode).toBe(201);
    expect((await create({ cookie: owner.cookie, referer: `${TEST_BASE_URL}/dashboard` })).statusCode).toBe(201);
  });

  it("does not ask bearer-token requests, or reads", async () => {
    const owner = await t.signedInOwner();
    const token = await t.tokenFor(owner);
    expect((await create(token.headers)).statusCode).toBe(201);
    expect((await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: { cookie: owner.cookie } })).statusCode).toBe(200);
  });
});

describe("rate limit helper", () => {
  it("answers rate_limited with a wait time once the limit is passed", async () => {
    const owner = await t.signedInOwner();
    const go = () => t.app.inject({ method: "POST", url: "/v1/projects", payload: { name: "My project" }, headers: { ...owner.headers, "x-case": "rate" } });
    expect((await go()).statusCode).toBe(201);
    expect((await go()).statusCode).toBe(201);
    const third = await go();
    expect(third.statusCode).toBe(429);
    expect(json(third)).toMatchObject({ code: "rate_limited", detail: { retryAfterSeconds: expect.any(Number) } });
  });
});

describe("event streams", () => {
  it("sends events and heartbeats, and ends the handler when the client disconnects", async () => {
    const owner = await t.signedInOwner();
    const base = await t.listen();
    (globalThis as { __sseEnded?: boolean }).__sseEnded = false;
    const abort = new AbortController();
    const res = await fetch(`${base}/v1/deployments/${newId(idPrefixes.deployment)}/logs/stream`, { headers: { cookie: owner.cookie }, signal: abort.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    const deadline = Date.now() + 5000;
    // Wait for the whole log event, not just its start: the rest of the line can arrive in a later chunk.
    while (!(seen.includes('"line":"first","step":null}\n\n') && seen.includes(": ping")) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += decoder.decode(value);
    }
    expect(seen).toContain('event: log\ndata: {"timestamp"');
    expect(seen).toContain('"line":"first","step":null}\n\n');
    expect(seen).toContain(": ping");

    abort.abort();
    await reader.cancel().catch(() => undefined);
    const until = Date.now() + 5000;
    while (!(globalThis as { __sseEnded?: boolean }).__sseEnded && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    expect((globalThis as { __sseEnded?: boolean }).__sseEnded).toBe(true);
  });

  it("answers internal when a stream route does not open the stream", async () => {
    const owner = await t.signedInOwner();
    const res = await t.app.inject({
      method: "GET", url: `/v1/deployments/${newId(idPrefixes.deployment)}/logs/stream`, headers: { ...owner.headers, "x-case": "no-stream" },
    });
    expect(res.statusCode).toBe(500);
    expect(json(res).code).toBe("internal");
  });
});
