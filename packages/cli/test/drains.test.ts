import { afterAll, afterEach, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp drains`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const stamp = "2026-01-01T00:00:00.000Z";
const drn = newId(idPrefixes.logDrain);
const drainOf = (over: Record<string, unknown> = {}) => ({
  id: drn, name: "logs", enabled: true, kind: "https",
  destination: { url: "https://logs.example.com/…gest", format: "ndjson", headerNames: ["Authorization"], site: null, dataset: null, host: null, port: null },
  projects: [], sources: ["runtime", "build", "request"], environments: ["production", "preview"],
  status: { lastSuccessAt: stamp, lastAttemptAt: stamp, lastError: null, sentLines: 12, droppedLines: 3 }, createdAt: stamp, updatedAt: stamp, ...over,
});
const plan = { dryRun: true, summary: "Would do it.", wouldDo: [{ action: "x", target: "logs" }], warnings: [] };

interface Call { method: string; path: string; query: URLSearchParams; body: unknown }
async function fake(handler: (c: Call) => [number, unknown]) {
  const calls: Call[] = [];
  const s = await startFakeServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += String(c);
    const u = new URL(req.url ?? "/", "http://x");
    const call: Call = { method: req.method ?? "", path: u.pathname, query: u.searchParams, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    const [status, body] = handler(call);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[], opts: { stdinText?: string } = {}) => runCli(argv, { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN }, ...opts });
  return { cli, calls };
}

describe("drains list", () => {
  it("shows where each goes (masked), what it carries, its state and its counts; --json is the API's list", async () => {
    const body = { items: [drainOf(), drainOf({ id: newId(idPrefixes.logDrain), name: "dd", kind: "datadog", destination: { url: null, format: null, headerNames: [], site: "datadoghq.eu", dataset: null, host: null, port: null }, projects: [{ id: newId(idPrefixes.project), slug: "shop", name: "Shop" }], status: { lastSuccessAt: null, lastAttemptAt: stamp, lastError: "The receiver answered 403.", sentLines: 0, droppedLines: 40 } })] };
    const s = await fake(() => [200, body]);
    const r = await s.cli(["drains", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "GET", path: "/v1/drains" });
    expect(r.stdout).toMatch(/NAME\s+GOES TO\s+CARRIES\s+STATE\s+SENT\s+DROPPED\s+LAST ERROR/);
    expect(r.stdout).toContain("https://logs.example.com/…gest (ndjson)");
    expect(r.stdout).toContain("Datadog datadoghq.eu");
    expect(r.stdout).toContain("failing");
    expect(r.stdout).toContain("The receiver answered 403.");
    expect((await s.cli(["drains", "list", "--json"])).json()).toEqual(body);
  });

  it("says how to add one when there are none", async () => {
    const s = await fake(() => [200, { items: [] }]);
    expect((await s.cli(["drains", "list"])).stdout).toContain("drains add");
  });
});

describe("drains add", () => {
  it("adds an https drain with headers, prints the signing secret once, and sends the filters", async () => {
    const s = await fake(() => [201, { ...drainOf(), signingSecret: "ds_secretvalue" }]);
    const r = await s.cli(["drains", "add", "logs", "--type", "https", "--url", "https://logs.example.com/ingest", "--format", "json", "--header", "Authorization: Bearer abc", "--header", "X-Team: ops", "--projects", "shop,blog", "--sources", "runtime,request", "--environments", "production"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "POST", path: "/v1/drains", body: {
      name: "logs", destination: { kind: "https", url: "https://logs.example.com/ingest", format: "json", headers: { Authorization: "Bearer abc", "X-Team": "ops" } },
      projects: ["shop", "blog"], sources: ["runtime", "request"], environments: ["production"],
    } });
    expect(r.stdout).toContain("ds_secretvalue");
    expect(r.stdout).toContain("shown only now");
  });

  it("reads a preset's key from standard input, never a flag", async () => {
    const s = await fake(() => [201, { ...drainOf({ kind: "datadog" }), signingSecret: null }]);
    const r = await s.cli(["drains", "add", "dd", "--type", "datadog", "--site", "datadoghq.eu", "--key-stdin"], { stdinText: "dd-key-12345678\n" });
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.body).toMatchObject({ name: "dd", destination: { kind: "datadog", site: "datadoghq.eu", apiKey: "dd-key-12345678" } });
    expect(r.stdout).not.toContain("dd-key-12345678");
    const axiom = await s.cli(["drains", "add", "ax", "--type", "axiom", "--dataset", "basecamp", "--key-stdin"], { stdinText: "xaat-token-1" });
    expect(axiom.code, axiom.stderr).toBe(0);
    expect(s.calls[1]!.body).toMatchObject({ destination: { kind: "axiom", dataset: "basecamp", token: "xaat-token-1" } });
    const bs = await s.cli(["drains", "add", "bs", "--type", "betterstack", "--host", "s1.eu.betterstackdata.com", "--key-stdin"], { stdinText: "bs-token-1" });
    expect(bs.code, bs.stderr).toBe(0);
    expect(s.calls[2]!.body).toMatchObject({ destination: { kind: "betterstack", host: "s1.eu.betterstackdata.com", token: "bs-token-1" } });
  });

  it("adds a syslog drain with the default port, and refuses what is missing or wrong before asking the server", async () => {
    const s = await fake(() => [201, { ...drainOf({ kind: "syslog" }), signingSecret: null }]);
    expect((await s.cli(["drains", "add", "sys", "--type", "syslog", "--host", "logs.example.com"])).code).toBe(0);
    expect(s.calls[0]!.body).toMatchObject({ destination: { kind: "syslog", host: "logs.example.com", port: 6514 } });
    for (const argv of [
      ["drains", "add", "x", "--type", "ftp"], ["drains", "add", "x", "--type", "https"], ["drains", "add", "x", "--type", "datadog", "--site", "datadoghq.eu"],
      ["drains", "add", "x", "--type", "syslog", "--host", "h", "--port", "99999"], ["drains", "add", "x", "--type", "https", "--url", "https://a.test", "--sources", "everything"],
    ]) expect((await s.cli(argv)).code, argv.join(" ")).toBe(2);
    expect(s.calls).toHaveLength(1);
  });

  it("--dry-run prints the plan and the request is a dry run", async () => {
    const s = await fake(() => [200, plan]);
    const r = await s.cli(["drains", "add", "logs", "--type", "https", "--url", "https://logs.example.com/ingest", "--dry-run"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.query.get("dryRun")).toBe("true");
    expect(r.stdout).toContain("Would do it.");
  });
});

describe("drains update, rm and test", () => {
  it("changes the name, the filters and the switch, and a new destination needs --type", async () => {
    const s = await fake(() => [200, drainOf({ enabled: false })]);
    const r = await s.cli(["drains", "update", "logs", "--rename", "main", "--sources", "build", "--disable", "--projects", ""]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "PATCH", path: "/v1/drains/logs", body: { name: "main", sources: ["build"], enabled: false, projects: [] } });
    expect((await s.cli(["drains", "update", "logs", "--url", "https://x.test"])).code).toBe(2);
    expect((await s.cli(["drains", "update", "logs"])).code).toBe(2);
    expect((await s.cli(["drains", "update", "logs", "--enable", "--disable"])).code).toBe(2);
  });

  it("removes with --yes, and tests: exit 0 when it arrived, the operation-failed code when not", async () => {
    const s = await fake((c) => (c.path.endsWith("/test") ? [200, { ok: false, error: "Could not reach the receiver (ECONNREFUSED)." }] : [200, { id: drn, deleted: true }]));
    const rm = await s.cli(["drains", "rm", "logs", "--yes"]);
    expect(rm.code, rm.stderr).toBe(0);
    expect(s.calls[0]).toMatchObject({ method: "DELETE", path: "/v1/drains/logs" });
    const test = await s.cli(["drains", "test", "logs"]);
    expect(test.code).toBe(7);
    expect(test.stderr).toContain("Could not reach the receiver");
    expect(s.calls[1]).toMatchObject({ method: "POST", path: "/v1/drains/logs/test" });
  });
});
