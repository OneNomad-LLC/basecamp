import { describe, expect, it } from "vitest";
import { assignableRoles, canManageMember, cronPreview, inZone, auditGroups, auditPhrase, ago, agoInline, duration, failureTitle, logTime, roleLabel, safeNext, scopeLabel, span, statusLabel, statusTone, stepLabel } from "./format.ts";

const now = Date.parse("2026-12-03T12:00:00.000Z");

describe("format", () => {
  it("says how long ago", () => {
    expect(ago("2026-12-03T11:59:30.000Z", now)).toBe("Just now");
    expect(ago("2026-12-03T11:48:00.000Z", now)).toBe("12m ago");
    expect(ago("2026-12-03T09:00:00.000Z", now)).toBe("3h ago");
    expect(ago("2026-12-01T09:00:00.000Z", now)).toBe("Dec 1");
    expect(ago("2025-11-30T09:00:00.000Z", now)).toBe("Nov 30, 2025");
  });

  it("says how long ago inside a sentence, keeping a month's capital", () => {
    expect(agoInline("2026-12-03T11:59:30.000Z", now)).toBe("just now");
    expect(agoInline("2026-12-03T11:48:00.000Z", now)).toBe("12m ago");
    expect(agoInline("2026-12-01T09:00:00.000Z", now)).toBe("Dec 1");
  });

  it("gives a log line its local date and time, padded so the lines align", () => {
    expect(logTime(new Date(2026, 0, 5, 4, 3, 7, 9).toISOString())).toBe("2026-01-05 04:03:07.009");
  });

  it("gives durations, and none without a start", () => {
    expect(duration(null, null, now)).toBeNull();
    expect(duration("2026-12-03T12:00:00.000Z", "2026-12-03T12:00:00.400Z")).toBe("Under 1s");
    expect(duration("2026-12-03T12:00:00.000Z", "2026-12-03T12:01:17.000Z")).toBe("1m 17s");
    expect(duration("2026-12-03T11:59:19.000Z", null, now)).toBe("41s");
    expect([400, 41_000, 49_685_115].map(span)).toEqual(["Under 1s", "41s", "13h 48m"]);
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

  it("words the DNS audit actions and groups them", () => {
    for (const a of ["dns.zone_create", "dns.zone_copy", "dns.nameservers_set", "dns.record_add"]) expect(auditPhrase(a), a).not.toBe(a);
    expect(auditGroups.some((g) => g.prefix === "dns.")).toBe(true);
  });

  it("words the cron audit actions and the outcomes of a run", () => {
    for (const a of ["cron.create", "cron.update", "cron.delete", "cron.run", "cron.secret_reveal", "cron.secret_rotate"]) expect(auditPhrase(a), a).not.toBe(a);
    expect(auditGroups.some((g) => g.prefix === "cron.")).toBe(true);
    expect([statusTone("succeeded"), statusTone("timed_out"), statusTone("running"), statusTone("skipped")]).toEqual(["live", "failed", "building", "skipped"]);
    expect([statusLabel("timed_out"), statusLabel("missed")]).toEqual(["Timed out", "Missed"]);
  });

  it("previews the next runs of a schedule on the chosen zone's clock, and says what is wrong with one that is not valid", () => {
    const from = new Date("2026-12-03T10:00:00.000Z");
    const p = cronPreview("0 9 * * *", "Europe/London", from, 3);
    expect("runs" in p && p.runs.map((d) => d.toISOString())).toEqual(["2026-12-04T09:00:00.000Z", "2026-12-05T09:00:00.000Z", "2026-12-06T09:00:00.000Z"]);
    const ny = cronPreview("0 9 * * *", "America/New_York", from, 1);
    expect("runs" in ny && ny.runs[0]!.toISOString()).toBe("2026-12-03T14:00:00.000Z");
    expect(cronPreview("61 * * * *", "UTC", from)).toHaveProperty("error");
    expect(cronPreview("* * * * *", "Mars/Base", from)).toHaveProperty("error");
    expect(cronPreview("0 0 31 2 *", "UTC", from)).toHaveProperty("error");
    expect(cronPreview("  ", "UTC", from)).toEqual({ error: "" });
    expect(inZone("2026-12-04T14:00:00.000Z", "America/New_York")).toBe("Fri 4 Dec 09:00");
  });

  it("words roles, and says who may give and change which", () => {
    expect(roleLabel("developer")).toBe("Developer");
    expect(roleLabel("auditor")).toBe("auditor");
    expect(assignableRoles(true)).toEqual(["admin", "developer", "viewer"]);
    expect(assignableRoles(false)).toEqual(["developer", "viewer"]);
    expect(canManageMember({ isOwner: true, role: null }, { role: "admin" })).toBe(true);
    expect(canManageMember({ isOwner: false, role: "admin" }, { role: "developer" })).toBe(true);
    expect(canManageMember({ isOwner: false, role: "admin" }, { role: "admin" })).toBe(false);
    for (const role of ["developer", "viewer", null]) expect(canManageMember({ isOwner: false, role }, { role: "viewer" })).toBe(false);
    expect(auditPhrase("member.remove")).toBe("Removed a member");
    expect(auditGroups.map((g) => g.prefix)).toEqual(expect.arrayContaining(["invite.", "member."]));
    expect(scopeLabel("members:manage")).toBe("Manage people");
  });

  it("keeps the sign-in redirect on this server", () => {
    const o = "https://deploy.example";
    expect(safeNext("/cli-login?code=BCDF-GHJK", o)).toBe("/cli-login?code=BCDF-GHJK");
    expect(safeNext("/tokens", o)).toBe("/tokens");
    for (const bad of [null, "", "tokens", "//evil.example", "/\\evil.example", "https://evil.example/", "/a\nb"]) expect(safeNext(bad, o)).toBeNull();
  });
});
