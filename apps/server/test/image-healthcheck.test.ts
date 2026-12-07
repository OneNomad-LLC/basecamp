import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The server image's HEALTHCHECK, run for real against a stand-in health route (the route itself answers 200 with
// status "degraded" when a part fails, so a check that only tests for a 2xx can never report the container unhealthy).
// The installer's wait and the guide read the same container health.

const dockerfile = readFileSync(join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "Dockerfile"), "utf8");
const cmd = JSON.parse(/HEALTHCHECK[^\n]*\\\n\s*CMD (\[.*\])/.exec(dockerfile)![1]!) as string[];

let answer: { status: number; body: string } = { status: 200, body: "{}" };
const server = http.createServer((_req, res) => { res.writeHead(answer.status, { "content-type": "application/json" }); res.end(answer.body); });
let port = 0;

beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  port = (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });

/** The exit code the container's health check would give for this answer from the health route. */
function healthExit(status: number, body: string, p = port): Promise<number | null> {
  answer = { status, body };
  const [bin, ...args] = cmd;
  // Not spawnSync: this process is the stand-in server and has to answer while the check runs.
  return new Promise((done) => {
    const child = spawn(bin!, args, { env: { ...process.env, CAMP_PORT: String(p) }, stdio: "ignore", timeout: 10_000 });
    child.on("close", (code) => done(code));
  });
}
const health = (status: string, database: string, proxy: string) => JSON.stringify({ status, version: "0.0.0", checks: { database, proxy } });

describe("the server image's health check (D8)", () => {
  it("is healthy when the database check is ok", async () => {
    expect(await healthExit(200, health("ok", "ok", "ok"))).toBe(0);
  });

  it("is unhealthy when the database check failed, though the route answered 200 degraded", async () => {
    expect(await healthExit(200, health("degraded", "fail", "ok"))).toBe(1);
  });

  it("does not depend on the proxy check: Caddy restarting must not flap the server", async () => {
    expect(await healthExit(200, health("degraded", "ok", "fail"))).toBe(0);
  });

  it("is unhealthy on an error status, on a body that is not the health answer, and when nothing answers", async () => {
    expect(await healthExit(503, "")).toBe(1);
    expect(await healthExit(200, "<html>a proxy</html>")).toBe(1);
    expect(await healthExit(200, "{}")).toBe(1);
    expect(await healthExit(200, health("ok", "ok", "ok"), 1)).toBe(1);
  });
});
