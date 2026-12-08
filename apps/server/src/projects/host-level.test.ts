import { describe, expect, it } from "vitest";
import { hostReady, REQUIRED_HOST_LEVEL, useProjectNetworks } from "./host-level.ts";

describe("the host level", () => {
  it("keeps apps on the shared network below the required level, and unset counts as 1", () => {
    expect(useProjectNetworks(undefined)).toBe(false);
    expect(useProjectNetworks(1)).toBe(false);
    expect(useProjectNetworks(REQUIRED_HOST_LEVEL)).toBe(true);
    expect(hostReady(REQUIRED_HOST_LEVEL + 1)).toBe(true);
  });
});
