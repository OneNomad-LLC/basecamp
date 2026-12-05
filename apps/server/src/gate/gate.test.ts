import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client.ts";
import { createGate } from "./gate.ts";
import { PASS, type GateCheck, type GateInput, type GateResult } from "./types.ts";

const db = {} as Db;
const input: Omit<GateInput, "country"> = { clientIp: "8.8.8.8", host: "a.test", method: "GET", path: "/", url: "/", scheme: "https", userAgent: "ua", cookies: {} };

/** A check whose policy is the hosts (and apps) it was last told about. */
function fake(name: string, answer: (i: GateInput) => GateResult = () => PASS) {
  const state = { hosts: new Set<string>(), apps: new Set<string>(), seen: [] as GateInput[], loads: 0 };
  const check: GateCheck = {
    name,
    load: async () => { state.loads++; return state.apps; },
    applies: (h) => state.hosts.has(h),
    check: (i) => { state.seen.push(i); return answer(i); },
  };
  return { check, state };
}

describe("the gate's decision", () => {
  it("passes a host no check has a policy for, without looking up a country", async () => {
    const a = fake("a");
    const country = vi.fn(() => "US");
    const gate = createGate({ db, checks: [a.check], country });
    expect(await gate.decide(input)).toEqual(PASS);
    expect(country).not.toHaveBeenCalled();
    expect(a.state.seen).toEqual([]);
  });

  it("asks each check that applies, with the country, and the first answer that is not a pass wins", async () => {
    const deny: GateResult = { pass: false, status: 403, body: "no" };
    const first = fake("first");
    const second = fake("second", () => deny);
    const third = fake("third");
    for (const f of [first, second, third]) f.state.hosts.add("a.test");
    const country = vi.fn(() => "NL");
    const gate = createGate({ db, checks: [first.check, second.check, third.check], country });
    expect(await gate.decide(input)).toEqual(deny);
    expect(country).toHaveBeenCalledOnce();
    expect(country).toHaveBeenCalledWith("8.8.8.8");
    expect(first.state.seen[0]).toMatchObject({ country: "NL", host: "a.test", clientIp: "8.8.8.8" });
    expect(third.state.seen).toEqual([]);
  });

  it("skips a check that has no policy for the host while another has", async () => {
    const a = fake("a");
    const b = fake("b");
    b.state.hosts.add("a.test");
    const gate = createGate({ db, checks: [a.check, b.check], country: () => null });
    await gate.decide(input);
    expect(a.state.seen).toEqual([]);
    expect(b.state.seen).toHaveLength(1);
    expect(b.state.seen[0]!.country).toBeNull();
  });

  it("passes when every check that applies passes", async () => {
    const a = fake("a");
    a.state.hosts.add("a.test");
    expect(await createGate({ db, checks: [a.check], country: () => null }).decide(input)).toEqual(PASS);
  });
});

describe("the gate's policy cache", () => {
  it("is read when told to load, holds the union of the checks' apps, and counts each load", async () => {
    const a = fake("a");
    const b = fake("b");
    a.state.apps = new Set(["app-1"]);
    b.state.apps = new Set(["app-1", "app-2"]);
    const gate = createGate({ db, checks: [a.check, b.check], country: () => null });
    expect(gate.gatedApps().size).toBe(0);
    const v = gate.version();
    await gate.load();
    expect([...gate.gatedApps()].sort()).toEqual(["app-1", "app-2"]);
    expect(gate.version()).toBe(v + 1);
    // A request after the policy changed sees the new policy, with no query per request.
    a.state.apps = new Set();
    b.state.apps = new Set();
    await gate.load();
    expect(gate.gatedApps().size).toBe(0);
  });

  it("folds loads that arrive while one is running into one more load, which sees the latest policy", async () => {
    const a = fake("a");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow: GateCheck = { ...a.check, load: async () => { a.state.loads++; await held; return a.state.apps; } };
    const gate = createGate({ db, checks: [slow], country: () => null });
    const loads = [gate.load(), gate.load(), gate.load()];
    release();
    await Promise.all(loads);
    expect(a.state.loads).toBe(2);
  });

  it("keeps the policy it had when a load fails", async () => {
    const a = fake("a");
    a.state.apps = new Set(["app-1"]);
    const gate = createGate({ db, checks: [a.check], country: () => null });
    await gate.load();
    a.check.load = async () => { throw new Error("db down"); };
    await expect(gate.load()).rejects.toThrow("db down");
    expect([...gate.gatedApps()]).toEqual(["app-1"]);
  });
});
