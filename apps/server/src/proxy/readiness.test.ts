import { describe, expect, it } from "vitest";
import { ApiException, apiError } from "@nomad-deploy/schema/errors";
import { createProxyReadiness } from "./readiness.ts";

// A12: the reason Caddy could not be set up is logged, once per distinct reason, instead of swallowed.
const refused = (why: string) => new ApiException(apiError("internal", undefined, { message: `The proxy could not set up: ${why}`, hint: "x" }));

describe("proxy readiness", () => {
  it("logs why it failed, once per reason, and is ready again after a success", async () => {
    const warnings: Array<Record<string, unknown>> = [];
    const log = { warn: (o: Record<string, unknown>) => { warnings.push(o); }, error: () => undefined };
    let outcome: "refused" | "500" | "ok" = "refused";
    const readiness = createProxyReadiness({
      log: () => log,
      ensure: async () => { if (outcome === "refused") throw refused("fetch failed"); if (outcome === "500") throw refused("Caddy answered 500"); },
    });
    await readiness.setUp();
    await readiness.setUp();
    expect(readiness.isReady()).toBe(false);
    expect(warnings).toEqual([{ reason: "The proxy could not set up: fetch failed" }]);
    outcome = "500";
    await readiness.setUp();
    expect(warnings).toHaveLength(2);
    outcome = "ok";
    await readiness.setUp();
    expect(readiness.isReady()).toBe(true);
    expect(readiness.lastReason()).toBe("");
  });

  it("does not need a logger yet (start-up runs it before the server exists)", async () => {
    const readiness = createProxyReadiness({ log: () => undefined, ensure: async () => { throw refused("down"); } });
    await readiness.setUp();
    expect(readiness.lastReason()).toContain("down");
  });
});
