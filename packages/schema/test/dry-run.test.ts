import { describe, expect, it } from "vitest";
import { dryRunPlanSchema } from "../src/routes/define.ts";
import { routeList } from "../src/routes/registry.ts";

// F20: every route that changes something accepts ?dryRun=true and can answer with the plan shape, so an MCP tool can say what it will do.
// A route may be exempt only with a reason here. Empty on purpose: sign-in, sign-out, setup, the CLI login handshake and uploads all
// answer a plan (what session, token or archive would be made), so an agent can still ask what they would do.
const exempt: Record<string, string> = {};

const changing = routeList.filter((r) => r.method !== "GET");

describe("dry runs on every changing route", () => {
  it.each(changing.filter((r) => !(r.operationId in exempt)).map((r) => [r.operationId, r] as const))("%s accepts dryRun and answers the plan", (_id, r) => {
    expect(Object.keys(r.query.shape)).toContain("dryRun");
    expect(r.query.parse({ dryRun: "true" })).toMatchObject({ dryRun: true });
    expect(r.dryRunResponse).toBe(dryRunPlanSchema);
  });

  it("exempts only changing routes that really lack it, each with a reason", () => {
    for (const [id, why] of Object.entries(exempt)) {
      const r = changing.find((x) => x.operationId === id);
      expect(r, `${id} is not a changing route`).toBeDefined();
      expect(Object.keys(r!.query.shape), id).not.toContain("dryRun");
      expect(why.trim(), id).not.toBe("");
    }
  });

  it("no GET route takes dryRun", () => {
    for (const r of routeList.filter((x) => x.method === "GET")) expect(Object.keys(r.query.shape), r.operationId).not.toContain("dryRun");
  });
});
