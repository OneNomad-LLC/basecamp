import { describe, expect, it } from "vitest";
import { advanceAt, decide, errorRateOf, percentAt, type MachineState } from "./machine.ts";

const T0 = new Date("2026-12-04T10:00:00Z");
const min = (n: number) => new Date(T0.getTime() + n * 60_000);
const state = (over: Partial<MachineState> = {}): MachineState => ({
  held: false, autoAdvance: true, stages: [{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 10 }], stageIndex: 0, stageStartedAt: T0, requests: 0, errors: 0, ...over,
});

describe("the stage machine", () => {
  it("waits for the stage's wait, then advances, and completes after the last stage", () => {
    expect(decide(state(), min(4))).toEqual({ do: "wait" });
    expect(decide(state(), min(5))).toEqual({ do: "advance" });
    expect(decide(state({ stageIndex: 1, stageStartedAt: min(5) }), min(14))).toEqual({ do: "wait" });
    expect(decide(state({ stageIndex: 1, stageStartedAt: min(5) }), min(15))).toEqual({ do: "complete" });
  });

  it("does not advance by itself when held or when auto-advance is off, and says when it would", () => {
    expect(decide(state({ held: true }), min(500))).toEqual({ do: "wait" });
    expect(decide(state({ autoAdvance: false }), min(500))).toEqual({ do: "wait" });
    expect(advanceAt(state({ held: true }))).toBeNull();
    expect(advanceAt(state({ autoAdvance: false }))).toBeNull();
    expect(advanceAt(state())).toEqual(min(5));
  });

  it("rolls back when more than 5% of at least 20 requests were 5xx, held or not, auto-advance or not", () => {
    const bad = { requests: 20, errors: 2 };
    for (const over of [{}, { held: true }, { autoAdvance: false }]) {
      const d = decide(state({ ...over, ...bad }), min(1));
      expect(d.do).toBe("rollback");
      expect(d).toMatchObject({ reason: expect.stringContaining("2 of 20") });
    }
  });

  it("does not roll back on the limit itself, on too few requests, or on a clean stage", () => {
    expect(decide(state({ requests: 20, errors: 1 }), min(1))).toEqual({ do: "wait" }); // exactly 5%
    expect(decide(state({ requests: 19, errors: 19 }), min(1))).toEqual({ do: "wait" });
    expect(decide(state({ requests: 500, errors: 0 }), min(1))).toEqual({ do: "wait" });
    expect(errorRateOf({ requests: 19, errors: 19 })).toBeNull();
    expect(errorRateOf({ requests: 40, errors: 4 })).toBe(0.1);
  });

  it("puts the 5xx rule before an advance that is due", () => {
    expect(decide(state({ requests: 100, errors: 50 }), min(60)).do).toBe("rollback");
  });

  it("reads the share from the stage, 100 past the last", () => {
    const stages = state().stages;
    expect(percentAt(stages, 0)).toBe(10);
    expect(percentAt(stages, 1)).toBe(50);
    expect(percentAt(stages, 2)).toBe(100);
  });
});
