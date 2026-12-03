import { describe, expect, it } from "vitest";
import { redeployCommand } from "@nomad-deploy/schema/brand";
import { NomadApiError, NomadNetworkError, NomadStreamClosedError, NomadUnexpectedResponseError } from "@nomad-deploy/sdk/errors";
import { apiError } from "@nomad-deploy/schema/errors";
import { diagnose } from "../../../apps/server/src/deploy/diagnose.ts";
import { parseExpiry } from "../src/commands/tokens.ts";
import { parseDuration } from "../src/commands/deploy.ts";
import { parseDurationMs } from "../src/duration.ts";
import { isTransient } from "../src/errors.ts";
import { parseSince } from "../src/log-stream.ts";
import { sleep } from "../src/sleep.ts";

// C22: the helpers that used to exist two or three times, now once each.

describe("the duration parser", () => {
  it("takes only the units a command allows, and a bare number only when asked", () => {
    expect(parseDurationMs("90", "smh", true)).toBe(90_000);
    expect(parseDurationMs("90", "smh")).toBeNull();
    expect(parseDurationMs("15m", "smh")).toBe(900_000);
    expect(parseDurationMs("2d", "smh")).toBeNull();
    expect(parseDurationMs("2w", "mhdw")).toBe(1_209_600_000);
    expect(parseDurationMs("1.5h", "smh")).toBeNull();
    expect(parseDurationMs("-5m", "smh")).toBeNull();
  });

  it("is what --timeout, --since and --expires use, each with its own units", () => {
    expect(parseDuration("2h")).toBe(7_200_000);
    expect(() => parseDuration("2d")).toThrow(/--timeout/);
    expect(() => parseDuration("0s")).toThrow(/--timeout/);
    expect(() => parseDuration("25h")).toThrow(/--timeout/);
    const now = new Date("2026-01-01T00:00:00.000Z");
    expect(parseSince("10m", now)).toBe("2025-12-31T23:50:00.000Z");
    expect(parseSince("1d", now)).toBe("2025-12-31T00:00:00.000Z");
    expect(() => parseSince("2w", now)).toThrow(/--since/);
    expect(parseExpiry("2w", now)).toBe("2026-01-15T00:00:00.000Z");
    expect(parseExpiry("2027-03-01", now)).toBe("2027-03-01T00:00:00.000Z");
    expect(() => parseExpiry("10s", now)).toThrow(/--expires/);
  });
});

describe("sleep", () => {
  it("waits, and ends early without throwing when the signal aborts", async () => {
    const started = Date.now();
    await sleep(60, new AbortController().signal);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const long = Date.now();
    await sleep(10_000, ac.signal);
    expect(Date.now() - long).toBeLessThan(2000);
    await sleep(10_000, AbortSignal.abort()); // already aborted: returns at once
  });
});

describe("isTransient: what a stream is reopened for", () => {
  it("is the network, a closed stream and a 5xx; not what the server says on purpose", () => {
    expect(isTransient(new NomadNetworkError("http://x", new Error("reset")))).toBe(true);
    expect(isTransient(new NomadStreamClosedError("http://x", "closed"))).toBe(true);
    expect(isTransient(new NomadUnexpectedResponseError("proxy", 502, "<html>", undefined))).toBe(true);
    expect(isTransient(new NomadApiError(apiError("internal"), undefined))).toBe(true);
    expect(isTransient(new NomadUnexpectedResponseError("odd", 404, "<html>", undefined))).toBe(false);
    expect(isTransient(new NomadApiError(apiError("not_found"), undefined))).toBe(false);
    expect(isTransient(new TypeError("a bug"))).toBe(false);
  });
});

describe("the redeploy command", () => {
  it("is one string, printed by the server's diagnosis and by the CLI", () => {
    expect(diagnose({ step: "build", deploymentId: "dep_x", appSlug: "web", port: 3000, memoryLimitMb: 512, lastLines: [], cancelled: true } as never).command).toBe(redeployCommand);
  });
});
