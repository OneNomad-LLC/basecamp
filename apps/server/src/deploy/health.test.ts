import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { waitUntilHealthy } from "./health.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, server };
}

const fast = { intervalMs: 20, requestTimeoutMs: 150, startupMs: 600 };

describe("waitUntilHealthy", () => {
  it.each([200, 204, 301, 302])("is healthy on a %i", async (status) => {
    const { url } = await listen((_req, res) => { res.writeHead(status, { location: "/elsewhere" }).end(); });
    expect(await waitUntilHealthy({ url, ...fast })).toMatchObject({ result: "healthy", saw: { status } });
  });

  it("keeps trying through errors and succeeds once the app comes up", async () => {
    let calls = 0;
    const { url } = await listen((_req, res) => { res.writeHead(++calls < 4 ? 503 : 200).end(); });
    const out = await waitUntilHealthy({ url, ...fast });
    expect(out).toMatchObject({ result: "healthy", saw: { status: 200 } });
    expect(calls).toBe(4);
  });

  it("gives up after the allowance and reports the last status it saw", async () => {
    const { url } = await listen((_req, res) => { res.writeHead(404).end(); });
    const out = await waitUntilHealthy({ url, ...fast });
    expect(out).toMatchObject({ result: "gave_up", saw: { status: 404 } });
  });

  it("reports refused when nothing listens", async () => {
    const { url, server } = await listen((_req, res) => res.end());
    await new Promise((r) => server.close(r));
    const out = await waitUntilHealthy({ url, ...fast });
    expect(out).toMatchObject({ result: "gave_up", saw: "refused" });
  });

  it("reports timeout when the app accepts but never answers, and does not wait longer than the allowance", async () => {
    const { url } = await listen(() => undefined);
    const began = Date.now();
    const out = await waitUntilHealthy({ url, ...fast });
    expect(out).toMatchObject({ result: "gave_up", saw: "timeout" });
    expect(Date.now() - began).toBeLessThan(fast.startupMs + 2 * fast.requestTimeoutMs + 300);
  });

  it("reports whole seconds waited", async () => {
    const { url } = await listen((_req, res) => { res.writeHead(500).end(); });
    const out = await waitUntilHealthy({ url, intervalMs: 50, requestTimeoutMs: 100, startupMs: 1200 });
    expect(out.waitedSeconds).toBeGreaterThanOrEqual(1);
    expect(out.waitedSeconds).toBeLessThanOrEqual(2);
  });

  it("stops at once when the container has exited, and says what it last saw", async () => {
    const { url } = await listen((_req, res) => { res.writeHead(502).end(); });
    let asked = 0;
    const out = await waitUntilHealthy({ url, ...fast, startupMs: 5000, hasExited: () => ++asked > 2 });
    expect(out).toMatchObject({ result: "exited", saw: { status: 502 } });
    expect(asked).toBe(3);
  });

  it("stops at once when the signal aborts, during a wait and during a request", async () => {
    const hang = await listen(() => undefined);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 100);
    const began = Date.now();
    expect(await waitUntilHealthy({ url: hang.url, ...fast, requestTimeoutMs: 5000, startupMs: 5000, signal: ctl.signal })).toMatchObject({ result: "aborted" });
    expect(Date.now() - began).toBeLessThan(1000);

    const bad = await listen((_req, res) => { res.writeHead(500).end(); });
    const ctl2 = new AbortController();
    setTimeout(() => ctl2.abort(), 100);
    expect(await waitUntilHealthy({ url: bad.url, intervalMs: 5000, startupMs: 60_000, signal: ctl2.signal })).toMatchObject({ result: "aborted", saw: { status: 500 } });
    expect(await waitUntilHealthy({ url: bad.url, signal: AbortSignal.abort() })).toMatchObject({ result: "aborted", saw: null });
  });
});
