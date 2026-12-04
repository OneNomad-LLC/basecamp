import { describe, expect, it } from "vitest";
import type { StoredFailure } from "@onenomad/schema/entities/deployment";
import { diagnose, LOG_HIDDEN, matchers } from "./diagnose.ts";
import { failureView, publicReason } from "./failure-view.ts";

const base = { step: "start_container", deploymentId: "dep_x", appSlug: "web", port: 3000, memoryLimitMb: 512, liveDeploymentId: null } as const;

describe("failureView", () => {
  const stored: StoredFailure = {
    step: "start_container", kind: "port_in_use", reason: "It could not listen: EADDRINUSE :::3000.", reasonWithoutLog: "It could not listen: (hidden).",
    lastLines: ["boot", "EADDRINUSE :::3000"], nextAction: "x", command: null, servingDeploymentId: null,
  };

  it("gives a caller who may read logs everything as stored", () => {
    expect(failureView(stored, true)).toEqual({ reason: stored.reason, lastLines: stored.lastLines, logsHidden: false });
  });

  it("gives a caller who may not an empty tail, the log-free reason and a flag", () => {
    expect(failureView(stored, false)).toEqual({ reason: "It could not listen: (hidden).", lastLines: [], logsHidden: true });
  });

  it("does not claim to hide anything when there was nothing to hide", () => {
    const nothing = { ...stored, lastLines: [], reasonWithoutLog: stored.reason };
    expect(failureView(nothing, false)).toEqual({ reason: stored.reason, lastLines: [], logsHidden: false });
  });

  it("never sends a reason it cannot vouch for: a failure stored without the log-free form, with lines, gets a plain sentence", () => {
    const old: StoredFailure = { ...stored };
    delete old.reasonWithoutLog;
    const view = failureView(old, false);
    expect(view.reason).not.toContain("EADDRINUSE");
    expect(view.logsHidden).toBe(true);
  });
});

describe("every matcher that quotes a log line has a log-free form", () => {
  // Facts that make a matcher quote: the diagnosis for each is made twice and the quoted text must be gone from the second.
  const cases: Array<[string, Parameters<typeof diagnose>[0]]> = [
    ["port_in_use", { ...base, lastLines: ["Error: listen EADDRINUSE: address already in use :::3000"], container: { exited: true, exitCode: 1, oomKilled: false } }],
    ["exited_early", { ...base, lastLines: ["Fatal: cannot read config file /etc/secret.yml"], container: { exited: true, exitCode: 3, oomKilled: false } }],
    ["compile_error", { ...base, step: "build", lastLines: ["src/a.ts(3,1): error TS2304: Cannot find name 'zzz'"], buildStep: "build: npm run build" }],
    ["install_network", { ...base, step: "build", lastLines: ["npm ERR! code ENOTFOUND registry.example.test"], buildStep: "Step 3/5 : RUN npm ci" }],
    ["unrecognised", { ...base, step: "build", lastLines: ["something odd"], buildStep: "custom-stage secret-tool --key=abc" }],
  ];

  it.each(cases)("%s", (kind, facts) => {
    const d = diagnose(facts);
    expect(d.kind).toBe(kind);
    expect(d.reasonWithoutLog).toContain(LOG_HIDDEN);
    for (const line of facts.lastLines) expect(d.reasonWithoutLog).not.toContain(line);
    expect(d.reasonWithoutLog).not.toContain(facts.buildStep ?? "\u0000");
    expect(d.reason).not.toBe(d.reasonWithoutLog);
  });

  it("keeps the reason as it was for a matcher that quotes nothing", () => {
    const d = diagnose({ ...base, step: "health_check", lastLines: ["hello"], check: { port: 3000, path: "/", saw: { status: 404 } }, container: { exited: false, exitCode: null, oomKilled: false } });
    expect(d.kind).toBe("health_path_not_found");
    expect(d.reasonWithoutLog).toBe(d.reason);
  });

  it("has a table to check against", () => {
    expect(matchers.length).toBeGreaterThan(20);
  });
});

describe("publicReason: the reason GitHub and chat notifications are given", () => {
  it("has no log line and no talk of scopes, but says where the line is", () => {
    const d = diagnose({ ...base, step: "build", lastLines: ["#9 ERROR: process \"/bin/sh -c pnpm build\" did not complete successfully: exit code: 1"], buildStep: "[builder 5/7] RUN pnpm build" });
    const told = publicReason({ ...d, servingDeploymentId: null } as StoredFailure);
    expect(told).not.toContain("pnpm build");
    expect(told).not.toMatch(/scope|logs:read/);
    expect(told).toContain("deployment's log in Nomad Basecamp");
  });

  it("gives a failure stored without the log-free form a plain sentence, not its log-quoting reason", () => {
    const old: StoredFailure = { step: "build", kind: "compile_error", reason: "It failed: secret-line.", lastLines: ["secret-line"], nextAction: "x", command: null, servingDeploymentId: null };
    const told = publicReason(old);
    expect(told).not.toContain("secret-line");
    expect(told).not.toMatch(/scope/);
  });
});
