import { afterAll, afterEach, describe, expect, it } from "vitest";
import { apiError } from "@onenomad/schema/errors";
import { brand } from "@onenomad/schema/brand";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// `camp usage`, through the real SDK against a fake server that records every request.

afterAll(cleanTempDirs);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((c) => c())); });

const TOKEN = `${brand.tokenPrefix}logintokenforthecli00000001`;
const T = "2026-12-03T10:00:00.000Z";
const point = { time: T, cpuPercent: 12.5, cpuPercentMax: 12.5, memoryBytes: 150_000_000, memoryBytesMax: 150_000_000, memoryLimitBytes: 512_000_000, networkRxBytes: 2_500, networkTxBytes: 1_200_000, blockReadBytes: 0, blockWriteBytes: 0, diskBytes: 48_000_000 };
const series = (over: Record<string, unknown> = {}) => ({
  range: "1h", resolution: "minute", from: T, to: T, environment: "env_x", points: [point, point], latest: point,
  peak: { cpuPercent: 80.25, memoryBytes: 300_000_000, networkRxBytes: 9_000, networkTxBytes: 5_000_000, diskBytes: 50_000_000 }, ...over,
});

async function fake(answer: (u: URL) => [number, unknown]) {
  const calls: URL[] = [];
  const s = await startFakeServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    calls.push(u);
    for await (const c of req) void c;
    const [status, body] = answer(u);
    sendJson(res, status, body);
  });
  closers.push(s.close);
  const cli = (argv: string[]) => runCli(["--project", "site", ...argv], { env: { CAMP_SERVER: s.url, CAMP_TOKEN: TOKEN } });
  return { cli, calls };
}

describe("usage", () => {
  it("prints the latest and the peak of each figure, in units a person reads", async () => {
    const s = await fake(() => [200, series()]);
    const r = await s.cli(["usage", "--app", "web"]);
    expect(r.code, r.stderr).toBe(0);
    expect(s.calls[0]!.pathname).toBe("/v1/projects/site/apps/web/usage");
    expect(Object.fromEntries(s.calls[0]!.searchParams)).toEqual({ range: "1h" });
    expect(r.stdout).toMatch(/LATEST\s+PEAK/);
    expect(r.stdout).toMatch(/CPU\s+12\.5%\s+80\.25%/);
    expect(r.stdout).toMatch(/Memory\s+150 MB of 512 MB\s+300 MB/);
    expect(r.stdout).toMatch(/Network out\s+1\.2 MB per minute\s+5\.0 MB/);
    expect(r.stdout).toMatch(/Disk\s+48\.0 MB\s+50\.0 MB/);
    expect(r.stdout).toContain("2 minute samples over 1h");
  });

  it("passes the range and the environment, and says an hour's point is an average", async () => {
    const s = await fake(() => [200, series({ range: "7d", resolution: "hour" })]);
    const r = await s.cli(["usage", "--app", "web", "--range", "7d", "--environment", "all"]);
    expect(r.code, r.stderr).toBe(0);
    expect(Object.fromEntries(s.calls[0]!.searchParams)).toEqual({ range: "7d", environment: "all" });
    expect(r.stdout).toContain("per average minute of the hour");
    expect(r.stdout).toContain("hourly samples over 7d");
  });

  it("gives the whole series with --json", async () => {
    const s = await fake(() => [200, series()]);
    const r = await s.cli(["usage", "--app", "web", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ resolution: "minute", latest: { cpuPercent: 12.5 }, peak: { cpuPercent: 80.25 }, points: [{}, {}] });
  });

  it("says so when nothing was sampled, instead of printing zeros", async () => {
    const s = await fake(() => [200, series({ points: [], latest: null, peak: null })]);
    const r = await s.cli(["usage", "--app", "web", "--range", "24h"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("No usage in the last 24h");
    expect(r.stdout).not.toContain("CPU");
  });

  it("refuses an unknown range before asking the server, and passes the server's refusals on", async () => {
    const s = await fake(() => [403, apiError("forbidden", { reason: "role_too_low", needs: "viewer" })]);
    const bad = await s.cli(["usage", "--app", "web", "--range", "30d"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--range is 1h, 24h, 7d");
    expect(s.calls).toHaveLength(0);
    const denied = await s.cli(["usage", "--app", "web"]);
    expect(denied.code).not.toBe(0);
  });
});
