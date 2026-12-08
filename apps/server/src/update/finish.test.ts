import { describe, expect, it } from "vitest";
import { hostFinish, type HostFacts } from "./finish.ts";
import type { UpdateRun } from "./host.ts";

const run = (over: Partial<UpdateRun> = {}): UpdateRun => ({ state: "none", version: null, requestedAt: null, startedAt: null, finishedAt: null, exitCode: null, code: null, message: null, notPickedUp: false, log: [], ...over });
const facts = (over: Partial<HostFacts> = {}): HostFacts => ({ hostLevel: 1, version: "0.2.0", canUpdate: true, run: run(), askedVersion: null, ...over });
const command = "sudo camp-admin upgrade --version 0.2.0";

describe("finishing the update on the host", () => {
  it("asks once when the host is behind and the updater is idle", () => {
    expect(hostFinish(facts())).toEqual({ behind: true, finishing: true, command: null, request: true });
    expect(hostFinish(facts({ run: run({ state: "succeeded", version: "0.2.0" }) })).request).toBe(true); // the old installer's own run
  });
  it("does nothing when the level is right", () => {
    expect(hostFinish(facts({ hostLevel: 2 }))).toEqual({ behind: false, finishing: false, command: null, request: false });
  });
  it("does not ask while a request is pending or running, but says it is finishing", () => {
    for (const state of ["requested", "running"]) expect(hostFinish(facts({ run: run({ state, version: "0.2.0" }) }))).toEqual({ behind: true, finishing: true, command: null, request: false });
  });
  it("leaves it to a person after a failed run of this version, and gives the command", () => {
    expect(hostFinish(facts({ run: run({ state: "failed", version: "0.2.0" }) }))).toEqual({ behind: true, finishing: false, command, request: false });
    expect(hostFinish(facts({ run: run({ state: "failed", version: "0.1.0" }) })).request).toBe(true); // another version's failure is not this one's
  });
  it("asks only once per version, even when the run ended without fixing the level", () => {
    expect(hostFinish(facts({ askedVersion: "0.2.0", run: run({ state: "succeeded", version: "0.2.0" }) }))).toEqual({ behind: true, finishing: false, command, request: false });
    expect(hostFinish(facts({ askedVersion: "0.1.0" })).request).toBe(true);
  });
  it("gives the command when there is no updater", () => {
    expect(hostFinish(facts({ canUpdate: false }))).toEqual({ behind: true, finishing: false, command, request: false });
  });
});
