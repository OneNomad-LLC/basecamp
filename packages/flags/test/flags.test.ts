import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FlagDefinition } from "@onenomad/schema/flags/evaluate";
import { createFlags, type Flags } from "../src/index.ts";

const checkout = (over: Partial<FlagDefinition> = {}): FlagDefinition => ({
  slug: "new-checkout", type: "boolean", variants: [{ name: "on", value: true }, { name: "off", value: false }],
  enabled: true, offVariant: "off", fallthrough: "on", rules: [], rollout: null, ...over,
});

// A stand-in for the definitions route: a version that is the ETag, 304 for the version the caller already holds, 401 for any other token.
let server: Server;
let url: string;
let version = "v1";
let flagsNow: FlagDefinition[] = [];
let down = false;
const seen: { auth: string | undefined; ifNoneMatch: string | undefined }[] = [];
const opened: Flags[] = [];
const flags = (o: Parameters<typeof createFlags>[0] = {}) => { const f = createFlags({ url, token: "cfl_test", ...o }); opened.push(f); return f; };

beforeEach(async () => {
  version = "v1"; flagsNow = [checkout()]; down = false; seen.length = 0;
  server = createServer((req, res) => {
    seen.push({ auth: req.headers.authorization, ifNoneMatch: req.headers["if-none-match"] });
    if (down) { req.socket.destroy(); return; }
    if (req.headers.authorization !== "Bearer cfl_test") { res.writeHead(401).end(); return; }
    if (req.headers["if-none-match"] === `"${version}"`) { res.writeHead(304, { etag: `"${version}"` }).end(); return; }
    res.writeHead(200, { "content-type": "application/json", etag: `"${version}"` }).end(JSON.stringify({ environment: "production", version, flags: flagsNow }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/flags/definitions?environment=production`;
});
afterEach(async () => {
  for (const f of opened.splice(0)) f.close();
  await new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); });
});

describe("@onenomad/flags", () => {
  it("evaluates locally with the shared evaluator and sends the token", async () => {
    flagsNow = [checkout({ enabled: true, fallthrough: "off", rules: [{ id: "r1", attribute: "plan", operator: "is", values: ["pro"], variant: "on" }] })];
    const f = flags();
    expect(await f.get("new-checkout", { plan: "pro" }, false)).toBe(true);
    expect(await f.get("new-checkout", { plan: "free" }, true)).toBe(false);
    expect(seen).toHaveLength(1); // two answers, one request
    expect(seen[0]!.auth).toBe("Bearer cfl_test");
  });

  it("gives the fallback for an unknown flag and for a flag of another type than the fallback", async () => {
    const f = flags();
    expect(await f.get("nope", {}, "x")).toBe("x");
    expect(await f.get("new-checkout", {}, "text")).toBe("text");
    expect(await f.get("new-checkout", {}, false)).toBe(true);
  });

  it("looks again with the ETag, takes a changed set without a restart, and sees 304 for an unchanged one", async () => {
    const f = flags();
    expect(await f.get("new-checkout", {}, false)).toBe(true);
    await f.refresh();
    expect(seen[1]!.ifNoneMatch).toBe('"v1"');
    expect(await f.get("new-checkout", {}, true)).toBe(true);
    version = "v2"; flagsNow = [checkout({ enabled: false })];
    await f.refresh();
    expect(seen[2]!.ifNoneMatch).toBe('"v1"');
    expect(await f.get("new-checkout", {}, true)).toBe(false);
    await f.refresh();
    expect(seen[3]!.ifNoneMatch).toBe('"v2"');
  });

  it("refreshes by itself on its interval", async () => {
    const f = flags({ refreshMs: 30 });
    expect(await f.get("new-checkout", {}, false)).toBe(true);
    version = "v2"; flagsNow = [checkout({ enabled: false })];
    const end = Date.now() + 10_000;
    while ((await f.get("new-checkout", {}, true)) !== false && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    expect(await f.get("new-checkout", {}, true)).toBe(false);
  });

  it("keeps the last good definitions through an outage and reports it", async () => {
    const errors: Error[] = [];
    const f = flags({ onError: (e) => errors.push(e) });
    expect(await f.get("new-checkout", {}, false)).toBe(true);
    down = true;
    await f.refresh();
    expect(errors).toHaveLength(1);
    expect(await f.get("new-checkout", {}, false)).toBe(true);
    down = false; version = "v2"; flagsNow = [checkout({ enabled: false })];
    await f.refresh();
    expect(await f.get("new-checkout", {}, true)).toBe(false);
  });

  it("answers the fallback when the server was never reachable, and when the token is refused", async () => {
    down = true;
    expect(await flags().get("new-checkout", {}, "fallback")).toBe("fallback");
    down = false;
    const errors: Error[] = [];
    expect(await flags({ token: "cfl_wrong", onError: (e) => errors.push(e) }).get("new-checkout", {}, false)).toBe(false);
    expect(errors[0]!.message).toMatch(/401/);
  });

  it("reads CAMP_FLAGS_URL and CAMP_FLAGS_TOKEN, and with neither it answers the fallback without a request", async () => {
    process.env.CAMP_FLAGS_URL = url; process.env.CAMP_FLAGS_TOKEN = "cfl_test";
    try {
      const f = createFlags(); opened.push(f);
      expect(await f.get("new-checkout", {}, false)).toBe(true);
    } finally { delete process.env.CAMP_FLAGS_URL; delete process.env.CAMP_FLAGS_TOKEN; }
    const before = seen.length;
    expect(await createFlags().get("new-checkout", {}, 7)).toBe(7);
    expect(seen).toHaveLength(before);
  });

  it("tells onError once, naming what is missing, when it has no address or no token", async () => {
    const errors: string[] = [];
    const f = createFlags({ onError: (e) => errors.push(e.message) });
    expect(await f.get("new-checkout", {}, 7)).toBe(7);
    await f.refresh();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("CAMP_FLAGS_URL and CAMP_FLAGS_TOKEN is not set");
    const g = createFlags({ url, onError: (e) => errors.push(e.message) });
    opened.push(g);
    expect(errors).toHaveLength(2);
    expect(errors[1]).toMatch(/CAMP_FLAGS_TOKEN is not set/);
    expect(errors[1]).not.toContain("CAMP_FLAGS_URL");
  });
});
