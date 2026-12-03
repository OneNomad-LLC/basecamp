import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApiException } from "@nomad-deploy/schema/errors";
import { getRoute, setRoute } from "./caddy.ts";

let server: Server | undefined;
const sockets = new Set<Socket>();
afterEach(() => new Promise<void>((resolve) => {
  for (const s of sockets) s.destroy();
  sockets.clear();
  if (server) server.close(() => resolve());
  else resolve();
}));

/** An admin address that accepts the connection and never answers, as a hung Caddy does. */
async function hungCaddy(): Promise<string> {
  server = createServer((s) => { sockets.add(s); s.on("error", () => undefined); });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("calls to Caddy's admin API (B10)", () => {
  it("give up on a Caddy that does not answer, and say which call it was", async () => {
    const adminUrl = await hungCaddy();
    const started = Date.now();
    const err = await getRoute("web.test", { adminUrl, timeoutMs: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiException);
    expect((err as ApiException).error.message).toMatch(/could not read route web\.test/);
    expect(Date.now() - started).toBeLessThan(3000);
    await expect(setRoute({ hostname: "web.test", upstream: "x:1", deploymentId: "dep_x" }, { adminUrl, timeoutMs: 300 })).rejects.toBeInstanceOf(ApiException);
  });
});
