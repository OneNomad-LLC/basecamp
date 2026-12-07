import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApiException } from "@onenomad/schema/errors";
import { getRoute, removeRoute, setRoute } from "./caddy.ts";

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

  it("try a read again when the connection drops, as it does while Caddy restarts its admin server, and never a write", async () => {
    let connections = 0;
    server = createServer((s) => {
      sockets.add(s);
      s.on("error", () => undefined);
      if (++connections === 1) return void s.destroy();
      s.once("data", () => s.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const adminUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    expect(await getRoute("web.test", { adminUrl })).toBeNull();
    expect(connections).toBe(2);
    connections = 0;
    await expect(removeRoute("web.test", { adminUrl })).rejects.toBeInstanceOf(ApiException);
    expect(connections).toBe(1);
  });
});
