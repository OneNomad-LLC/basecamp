import { describe, expect, it } from "vitest";
import { doctorText } from "@onenomad/schema/entities/doctor";
import { backupCheck, certificateCheck, doctorCheckNames, offServerCheck, runChecks, servicesCheck, type DoctorProbes } from "./doctor.ts";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const GB = 1024 ** 3;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const daysFrom = (d: number) => new Date(Date.now() + d * 86_400_000 + 3_600_000);

/** Probes that find everything fine; a test changes the one it is about. */
const fine = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  version: "0.1.0", now: NOW,
  disk: async () => ({ free: 50 * GB, total: 100 * GB }),
  memory: () => ({ available: 2 * GB, total: 4 * GB }),
  docker: async () => "29.0.0",
  builderImage: async () => true,
  certificates: async () => null,
  backup: async () => ({ status: "succeeded", startedAt: hoursAgo(3), finishedAt: hoursAgo(3), error: null }),
  offServer: async () => ({ configured: false, last: null }),
  pendingMigrations: async () => 0,
  services: async () => [],
  storage: async () => "none",
  composeDrift: () => [],
  hostLevel: 2,
  ...over,
});
const statusOf = (r: Awaited<ReturnType<typeof runChecks>>, name: string) => r.checks.find((c) => c.name === name)!;

describe("doctor: a healthy server", () => {
  it("has every check, all ok, and says so", async () => {
    const r = await runChecks(fine());
    expect(r.checks.map((c) => c.name)).toEqual([...doctorCheckNames]);
    expect(r.checks.every((c) => c.status === "ok" && c.fix === null)).toBe(true);
    expect(r).toMatchObject({ ok: true, version: "0.1.0", checkedAt: NOW.toISOString() });
    expect(doctorText(r)).toContain("Everything is fine.");
  });
});

describe("doctor: the host's level", () => {
  it("warns with the upgrade command when the host is behind", async () => {
    const c = statusOf(await runChecks(fine({ hostLevel: 1 })), "host");
    expect(c.status).toBe("warn");
    expect(c.fix).toContain("sudo camp-admin upgrade --version");
    expect(statusOf(await runChecks(fine()), "host").status).toBe("ok");
  });
});

describe("doctor: compose.yml against what runs", () => {
  const compose = (drift: string[] | null) => runChecks(fine({ composeDrift: () => drift })).then((r) => statusOf(r, "compose"));

  it("is ok when nothing differs, and when the server cannot see the file (only camp-admin on the host can)", async () => {
    expect((await compose([])).status).toBe("ok");
    const unknown = await compose(null);
    expect(unknown.status).toBe("ok");
    expect(unknown.message).toContain("camp-admin doctor");
  });

  it("warns, without failing the report, and names the services and the command that applies the file", async () => {
    const r = await runChecks(fine({ composeDrift: () => ["postgres", "caddy"] }));
    const c = statusOf(r, "compose");
    expect(c.status).toBe("warn");
    expect(c.message).toContain("postgres and caddy run an older definition");
    expect(c.fix).toContain("camp-admin upgrade --version 0.1.0");
    expect(r.ok).toBe(true);
    expect((await compose(["caddy"])).message).toContain("caddy runs an older");
  });
});

describe("doctor: disk and memory thresholds", () => {
  const disk = (freePercent: number) => runChecks(fine({ disk: async () => ({ free: freePercent * GB, total: 100 * GB }) })).then((r) => statusOf(r, "disk"));

  it("warns under 15% free and fails under 5%, and names the numbers and a fix", async () => {
    expect((await disk(15)).status).toBe("ok");
    expect((await disk(14.9)).status).toBe("warn");
    expect((await disk(5)).status).toBe("warn");
    const bad = await disk(4.9);
    expect(bad.status).toBe("fail");
    expect(bad.message).toContain("4.9 GB of 100.0 GB");
    expect(bad.fix).toMatch(/docker image prune/);
  });

  it("judges memory by what is available", async () => {
    const mem = (avail: number) => runChecks(fine({ memory: () => ({ available: avail * GB, total: 10 * GB }) })).then((r) => statusOf(r, "memory").status);
    expect(await mem(2)).toBe("ok");
    expect(await mem(0.9)).toBe("warn");
    expect(await mem(0.2)).toBe("fail");
  });
});

describe("doctor: a check that cannot be made is a failed check", () => {
  it("reports Docker not reachable with the reason, and the rest still run", async () => {
    const r = await runChecks(fine({ docker: async () => { throw new Error("connect ENOENT /var/run/docker.sock"); } }));
    expect(statusOf(r, "docker")).toMatchObject({ status: "fail" });
    expect(statusOf(r, "docker").message).toContain("ENOENT");
    expect(statusOf(r, "disk").status).toBe("ok");
    expect(r.ok).toBe(false);
    expect(doctorText(r)).toMatch(/1 check failed\./);
  });

  it("fails when the builder image is missing", async () => {
    expect(statusOf(await runChecks(fine({ builderImage: async () => false })), "builder_image")).toMatchObject({ status: "fail" });
  });

  it("fails on a migration that was not applied", async () => {
    const c = statusOf(await runChecks(fine({ pendingMigrations: async () => 2 })), "migrations");
    expect(c).toMatchObject({ status: "fail" });
    expect(c.message).toContain("2 database changes are not applied");
  });

  it("fails when buckets exist and the object storage does not run", async () => {
    expect(statusOf(await runChecks(fine({ storage: async () => "stopped" })), "storage").status).toBe("fail");
    expect(statusOf(await runChecks(fine({ storage: async () => "running" })), "storage").status).toBe("ok");
  });
});

describe("doctor: certificates", () => {
  it("is ok on plain http", () => {
    expect(certificateCheck(null).status).toBe("ok");
  });

  it("is ok with plenty of days left, and says which expires first", () => {
    const c = certificateCheck([{ name: "deploy.example.com", own: true, expires: daysFrom(60) }, { name: "web.example.com", own: false, expires: daysFrom(40) }]);
    expect(c.status).toBe("ok");
    expect(c.message).toMatch(/web\.example\.com in 40 days/);
  });

  it("warns under 14 days, fails under 3, and a missing one for the server's own name fails but for an app only warns", () => {
    expect(certificateCheck([{ name: "a.example.com", own: false, expires: daysFrom(10) }]).status).toBe("warn");
    expect(certificateCheck([{ name: "a.example.com", own: false, expires: daysFrom(2) }]).status).toBe("fail");
    expect(certificateCheck([{ name: "deploy.example.com", own: true, expires: null }]).status).toBe("fail");
    const app = certificateCheck([{ name: "web.example.com", own: false, expires: null }, { name: "deploy.example.com", own: true, expires: daysFrom(80) }]);
    expect(app.status).toBe("warn");
    expect(app.message).toContain("web.example.com: no certificate yet");
    expect(app.fix).toMatch(/ports 80 and 443/);
  });
});

describe("doctor: the latest backup", () => {
  const ok = { status: "succeeded", startedAt: hoursAgo(1), finishedAt: hoursAgo(1), error: null };

  it("warns when there never was one, warns over 26 hours, fails when the latest failed", () => {
    expect(backupCheck(null, NOW).status).toBe("warn");
    expect(backupCheck({ ...ok, finishedAt: hoursAgo(25.9) }, NOW).status).toBe("ok");
    expect(backupCheck({ ...ok, finishedAt: hoursAgo(26.5) }, NOW).status).toBe("warn");
    const failed = backupCheck({ ...ok, status: "failed", error: "pg_dump failed" }, NOW);
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("pg_dump failed");
  });

  it("tells a running backup from a stuck one", () => {
    expect(backupCheck({ status: "running", startedAt: hoursAgo(0.1), finishedAt: null, error: null }, NOW).status).toBe("ok");
    expect(backupCheck({ status: "running", startedAt: hoursAgo(5), finishedAt: null, error: null }, NOW).status).toBe("fail");
  });
});

describe("doctor: the off-server copy and the databases", () => {
  it("is ok with no target, fails on a failed copy with its reason, ok when it arrived", () => {
    expect(offServerCheck({ configured: false, last: null }, NOW).status).toBe("ok");
    const failed = offServerCheck({ configured: true, last: { status: "failed", error: "AccessDenied", at: hoursAgo(2) } }, NOW);
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("AccessDenied");
    expect(offServerCheck({ configured: true, last: { status: "uploaded", error: null, at: hoursAgo(2) } }, NOW).status).toBe("ok");
  });

  it("fails on a failed database, warns on one that is not running", () => {
    expect(servicesCheck([]).status).toBe("ok");
    expect(servicesCheck([{ name: "main", status: "running", reason: null }]).status).toBe("ok");
    expect(servicesCheck([{ name: "main", status: "stopped", reason: null }]).status).toBe("warn");
    const c = servicesCheck([{ name: "main", status: "failed", reason: "out of memory" }, { name: "cache", status: "running", reason: null }]);
    expect(c.status).toBe("fail");
    expect(c.message).toContain("main (out of memory)");
  });
});
