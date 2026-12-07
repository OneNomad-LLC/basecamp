import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { GATE_HEADERS, GATE_PATH } from "../proxy/caddy.ts";
import { registerGateEndpoint } from "./endpoint.ts";
import type { Gate } from "./gate.ts";
import { deriveGateSecret, gateReady, isGatedApp, policyChanged, startGate, stopGate } from "./index.ts";
import { syncEdgeRoutes } from "./sync.ts";

// A gate whose first read of the policy fails (the database was not there yet): until a read works, nothing is let through on the routes that ask, and a route a deploy writes
// asks too; the read is retried on a timer without waiting for the next change.
vi.mock("./sync.ts", () => ({ syncEdgeRoutes: vi.fn(async () => []) }));

const db = {} as Db;
const key = Buffer.alloc(32, 5);
const settle = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };

function fakeGate(loads: (n: number) => void | Promise<void>) {
  let n = 0;
  const decide = vi.fn(async () => ({ pass: true as const }));
  const gate: Gate = { decide, load: async () => { await loads(++n); }, gatedApps: () => new Set(["app_with_policy"]), version: () => n };
  return { gate, decide, loadCount: () => n };
}
afterEach(() => { stopGate(); vi.mocked(syncEdgeRoutes).mockReset().mockResolvedValue([]); });

describe("the gate when its first read of the policy fails", () => {
  it("holds the routes that ask with a 503 and gates every app, until a retry reads the policy", async () => {
    const f = fakeGate((n) => { if (n < 3) throw new Error("db down"); });
    await expect(startGate(f.gate, { db, caddy: { adminUrl: "http://x" }, retryMs: 10 })).rejects.toThrow("db down");
    expect(gateReady()).toBe(false);
    expect(isGatedApp("any_app")).toBe(true); // a route a deploy writes now asks the gate

    const server = Fastify();
    await server.register(cookie);
    registerGateEndpoint(server, { key, gate: f.gate });
    const ask = () => server.inject({ method: "GET", url: GATE_PATH, headers: { [GATE_HEADERS.secret]: deriveGateSecret(key), [GATE_HEADERS.clientIp]: "203.0.113.7", [GATE_HEADERS.host]: "a.test", [GATE_HEADERS.uri]: "/" } });
    const held = await ask();
    expect(held.statusCode).toBe(503);
    expect(f.decide).not.toHaveBeenCalled();

    await settle(gateReady); // the second retry reads it
    expect(gateReady()).toBe(true);
    expect(f.loadCount()).toBe(3);
    expect(isGatedApp("any_app")).toBe(false);
    expect(isGatedApp("app_with_policy")).toBe(true);
    expect((await ask()).statusCode).toBe(204);
    expect(syncEdgeRoutes).toHaveBeenCalled();
    await server.close();
  });

  it("tries the routes again when the read worked and the write to Caddy did not, without waiting for the next change", async () => {
    vi.mocked(syncEdgeRoutes).mockRejectedValueOnce(new Error("caddy down")).mockRejectedValueOnce(new Error("caddy down")).mockResolvedValue([]);
    const f = fakeGate(() => undefined);
    await expect(startGate(f.gate, { db, caddy: { adminUrl: "http://x" }, retryMs: 10 })).rejects.toThrow("caddy down");
    expect(gateReady()).toBe(true); // the policy is read: the gate answers from it
    await settle(() => vi.mocked(syncEdgeRoutes).mock.calls.length >= 3);
    expect(vi.mocked(syncEdgeRoutes).mock.calls.length).toBe(3);
    await new Promise((r) => setTimeout(r, 60));
    expect(vi.mocked(syncEdgeRoutes).mock.calls.length).toBe(3); // and stops once it worked
  });

  it("is a no-op before the gate has started, and leaves every address ungated", async () => {
    await policyChanged();
    expect(gateReady()).toBe(true);
    expect(isGatedApp("x")).toBe(false);
  });
});
