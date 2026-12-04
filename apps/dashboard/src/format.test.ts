import { describe, expect, it } from "vitest";
import { auditGroups, auditPhrase, ago, duration, failureTitle, safeNext, scopeLabel, statusLabel, statusTone, stepLabel } from "./format.ts";

const now = Date.parse("2026-12-03T12:00:00.000Z");

describe("format", () => {
  it("says how long ago", () => {
    expect(ago("2026-12-03T11:59:30.000Z", now)).toBe("Just now");
    expect(ago("2026-12-03T11:48:00.000Z", now)).toBe("12m ago");
    expect(ago("2026-12-03T09:00:00.000Z", now)).toBe("3h ago");
    expect(ago("2026-12-01T09:00:00.000Z", now)).toBe("Dec 1");
    expect(ago("2025-11-30T09:00:00.000Z", now)).toBe("Nov 30, 2025");
  });

  it("gives durations, and none without a start", () => {
    expect(duration(null, null, now)).toBeNull();
    expect(duration("2026-12-03T12:00:00.000Z", "2026-12-03T12:00:00.400Z")).toBe("Under 1s");
    expect(duration("2026-12-03T12:00:00.000Z", "2026-12-03T12:01:17.000Z")).toBe("1m 17s");
    expect(duration("2026-12-03T11:59:19.000Z", null, now)).toBe("41s");
  });

  it("shows unknown enum values as they are", () => {
    expect(statusLabel("paused")).toBe("Paused");
    expect(statusTone("checking")).toBe("building");
    expect(statusTone("paused")).toBe("paused");
    expect(stepLabel("switch_traffic")).toBe("Switch Traffic");
    expect(stepLabel("warm_cache")).toBe("Warm Cache");
    expect(scopeLabel("logs:read")).toBe("Read logs");
    expect(scopeLabel("tokens:manage")).toBe("Manage tokens");
    expect(scopeLabel("billing:write")).toBe("billing:write");
    expect(failureTitle("wrong_port", "health_check")).toBe("The app listens on another port");
    expect(failureTitle("something_new", "health_check")).toBe("Health check failed");
    expect(failureTitle("something_new", "warm_cache")).toBe("Failed at Warm Cache");
  });

  it("words audit actions, and keeps unknown ones", () => {
    expect(auditPhrase("env.set")).toBe("Set a variable");
    expect(auditPhrase("warp.engage")).toBe("warp.engage");
    expect(auditGroups.every((g) => g.prefix.endsWith("."))).toBe(true);
  });

  it("keeps the sign-in redirect on this server", () => {
    const o = "https://deploy.example";
    expect(safeNext("/cli-login?code=BCDF-GHJK", o)).toBe("/cli-login?code=BCDF-GHJK");
    expect(safeNext("/tokens", o)).toBe("/tokens");
    for (const bad of [null, "", "tokens", "//evil.example", "/\\evil.example", "https://evil.example/", "/a\nb"]) expect(safeNext(bad, o)).toBeNull();
  });
});
