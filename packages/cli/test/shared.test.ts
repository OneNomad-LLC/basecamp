import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { redeployCommand } from "@onenomad/schema/brand";
import { NomadApiError, NomadNetworkError, NomadStreamClosedError, NomadUnexpectedResponseError } from "@onenomad/sdk/errors";
import { apiError } from "@onenomad/schema/errors";
import { diagnose } from "../../../apps/server/src/deploy/diagnose.ts";
import { parseExpiry } from "../src/commands/tokens.ts";
import { parseDuration } from "../src/commands/deploy.ts";
import { parseDurationMs } from "../src/duration.ts";
import { isTransient } from "../src/errors.ts";
import { parseSince } from "../src/log-stream.ts";
import { planPack, writeArchive } from "../src/pack.ts";
import { sleep } from "../src/sleep.ts";
import { makeTempDir, runCli } from "../src/testing.ts";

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

describe("nits", () => {
  it("--since with a time and no zone is UTC, whatever the machine's zone", () => {
    expect(parseSince("2026-01-01T12:00:00", new Date())).toBe("2026-01-01T12:00:00.000Z");
    expect(parseSince("2026-01-01T12:00", new Date())).toBe("2026-01-01T12:00:00.000Z");
    expect(parseSince("2026-01-01T12:00:00+02:00", new Date())).toBe("2026-01-01T10:00:00.000Z");
    expect(parseSince("2026-01-01", new Date())).toBe("2026-01-01T00:00:00.000Z");
  });

  it("Ctrl-C stops the pack walk", async () => {
    const root = makeTempDir("nd-nit-");
    writeFileSync(join(root, "a.txt"), "a");
    await expect(planPack(root, { signal: AbortSignal.abort() })).rejects.toBeTruthy();
    await expect(writeArchive({ root, files: [{ path: "a.txt", size: 1, executable: false }], leftOut: [], skipped: [], totalBytes: 1, ignoreFilesRead: [], problems: [] }, join(root, "x.tar.gz"), AbortSignal.abort())).rejects.toBeTruthy();
  });

  it("Ctrl-C ends the question 'type yes' and the command exits 130", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true }); // never answers
    const r = await runCli(["rollback", "web"], {
      tty: true, stdin, signal: AbortSignal.timeout(200),
      client: { appsRollback: async () => ({ dryRun: true, summary: "Would roll back.", wouldDo: [], warnings: [] }) },
      env: { CAMP_SERVER: "http://x.test", CAMP_TOKEN: "camp_aaaaaaaaaaaaaaaaaaaaaaaa", CAMP_PROJECT: "p" },
    });
    expect(r.code).toBe(130);
  });

  it("a Ctrl-C pressed before the question is asked also ends it (an abort that already happened fires no event)", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true }); // never answers
    const started = Date.now();
    const r = await runCli(["rollback", "web"], {
      tty: true, stdin, signal: AbortSignal.abort(),
      client: { appsRollback: async () => ({ dryRun: true, summary: "Would roll back.", wouldDo: [], warnings: [] }) },
      env: { CAMP_SERVER: "http://x.test", CAMP_TOKEN: "camp_aaaaaaaaaaaaaaaaaaaaaaaa", CAMP_PROJECT: "p" },
    });
    expect(r.code).toBe(130);
    expect(Date.now() - started).toBeLessThan(10_000);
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
