import { describe, expect, it } from "vitest";
import { drainKinds, drainTestSchema, UNVERIFIED_DRAIN_NOTE, unverifiedNoteFor } from "../src/entities/drain.ts";

describe("the note on drains that were never run against a live service", () => {
  it("is set for the Datadog, Axiom and Better Stack presets, and for no other kind", () => {
    for (const kind of drainKinds) {
      const unverified = ["datadog", "axiom", "betterstack"].includes(kind);
      expect(unverifiedNoteFor(kind), kind).toBe(unverified ? UNVERIFIED_DRAIN_NOTE : null);
    }
    expect(UNVERIFIED_DRAIN_NOTE).toMatch(/not verified/i);
  });

  it("travels with a test result", () => {
    expect(drainTestSchema.parse({ ok: true, error: null, note: UNVERIFIED_DRAIN_NOTE }).note).toBe(UNVERIFIED_DRAIN_NOTE);
  });
});
