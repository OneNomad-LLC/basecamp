import { describe, expect, it } from "vitest";
import { routeList } from "@nomad-deploy/schema/routes/registry";
import { closeDb, createDb } from "../src/db/client.ts";
import { createServer, unhandledRoutes } from "../src/http/server.ts";
import { withTestApp } from "./app.ts";

const t = withTestApp();

describe("GET /v1/health", () => {
  it("answers ok with the database checked, with no sign-in", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", version: "0.0.0-test", checks: { database: "ok" } });
  });

  it("answers degraded, still 200, when another check fails", async () => {
    const app = await createServer({ ...t.deps, healthChecks: { proxy: async () => "fail" } });
    const res = await app.inject({ method: "GET", url: "/v1/health" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "degraded", checks: { database: "ok", proxy: "fail" } });
  });

  it("answers degraded, never 5xx, when the database is down", async () => {
    const db = createDb(t.url);
    await closeDb(db);
    const app = await createServer({ ...t.deps, db });
    const res = await app.inject({ method: "GET", url: "/v1/health" });
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "degraded", checks: { database: "fail" } });
  });
});

// A15: the route is public and every call checks the database and the proxy, so one address may only ask so often.
describe("GET /v1/health rate limit", () => {
  const withProxyTrust = () => createServer({ ...t.deps, config: { ...t.deps.config, trustProxy: true } });
  const askAs = (app: Awaited<ReturnType<typeof withProxyTrust>>, ip: string) => app.inject({ method: "GET", url: "/v1/health", headers: { "x-forwarded-for": ip } });

  it("refuses an address that asks far more often than any monitor would, and only that address", async () => {
    const app = await withProxyTrust();
    let last = 0;
    for (let i = 0; i < 130; i++) last = (await askAs(app, "203.0.113.9")).statusCode;
    const other = await askAs(app, "203.0.113.10");
    await app.close();
    expect(last).toBe(429);
    expect(other.statusCode).toBe(200);
  });

  it("never limits the machine itself: the container's own check runs every 10 seconds, and the installer waits on it", async () => {
    const app = await withProxyTrust();
    for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      for (let i = 0; i < 200; i++) expect((await askAs(app, ip)).statusCode).toBe(200);
    }
    await app.close();
  });

  it("keeps the answer's shape and status for a caller inside the limit", async () => {
    const app = await withProxyTrust();
    const res = await askAs(app, "203.0.113.11");
    await app.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok", version: "0.0.0-test", checks: { database: "ok" } });
  });
});

describe("unknown routes", () => {
  it("get the error model", async () => {
    const res = await t.app.inject({ method: "DELETE", url: "/nowhere" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: "not_found", status: 404 });
  });
});

describe("the contract's routes", () => {
  it("lists the ones that still have no handler", () => {
    const todo = unhandledRoutes(t.app);
    // Each endpoint task removes its routes from this list. Run with --reporter verbose to read it.
    console.info(`Unhandled routes (${todo.length} of ${routeList.length}): ${todo.join(", ")}`);
    expect(todo).not.toContain("health");
    const known = routeList.map((r) => r.operationId) as string[];
    expect(todo.every((id) => known.includes(id))).toBe(true);
  });
});
