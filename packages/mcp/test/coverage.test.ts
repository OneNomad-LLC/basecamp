import { routeList } from "@onenomad/schema/routes/registry";
import { describe, expect, it } from "vitest";
import { coverage } from "../src/coverage.ts";
import { createTools } from "../src/tools.ts";

// Every route of the API is a tool of the MCP server, or is left out for a stated reason (docs/agents/MCP.md). Typecheck already refuses a
// registry route with no entry; this checks the list both ways against the registry and against what each tool really calls.

describe("MCP coverage of the API", () => {
  const ids: string[] = routeList.map((r) => r.operationId);
  const tools = createTools({ local: { deployFolder: async () => { throw new Error("not called"); } } });
  const entries = Object.entries(coverage);

  it("names every route of the registry, and no route that does not exist", () => {
    expect(ids.filter((id) => !(id in coverage))).toEqual([]);
    expect(Object.keys(coverage).filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("lists, under each route, exactly the tools that call it, and each tool's operations are all named", () => {
    const wrong: string[] = [];
    for (const [id, c] of entries) {
      const calling = tools.filter((t) => (t.ops as readonly string[]).includes(id)).map((t) => t.name).sort();
      if ("tools" in c) {
        if (c.tools.length === 0) wrong.push(`${id}: no tool named`);
        else if (JSON.stringify([...c.tools].sort()) !== JSON.stringify(calling)) wrong.push(`${id}: names ${c.tools.join(", ")} but ${calling.join(", ") || "no tool"} call it`);
      } else if (calling.length) wrong.push(`${id}: is left out or superseded but ${calling.join(", ")} call it`);
    }
    expect(wrong).toEqual([]);
  });

  it("leaves out only routes with a real reason", () => {
    const left = entries.filter(([, c]) => "leftOut" in c);
    expect(left.length).toBeGreaterThan(0);
    for (const [id, c] of left) {
      const reason = (c as { leftOut: string }).leftOut;
      expect(reason.length, id).toBeGreaterThan(40);
      expect(reason, id).toMatch(/\.$/);
    }
  });

  it("points a superseded route at a different route that has a tool", () => {
    for (const [id, c] of entries) {
      if (!("supersededBy" in c)) continue;
      const twin = coverage[c.supersededBy];
      expect(c.supersededBy, id).not.toBe(id);
      expect(twin && "tools" in twin, `${id} -> ${c.supersededBy}`).toBe(true);
    }
  });

  it("has no tool for a route MCP.md rules out, and says so in its reason", () => {
    const named = new Set(tools.flatMap((t) => t.ops as readonly string[]));
    const never = ["tokensCreate", "tokensList", "tokensRevoke", "tokensRevokeCurrent", "projectsDelete", "appsDelete", "storageServicesPublicAccess", "servicesPublicAccess", "storageBucketsObjectsUpload", "storageBucketsObjectsDelete", "cronSecretGet", "cronSecretRotate", "flagsTokenGet", "flagsTokenRotate", "accountPasswordChange"];
    expect(never.filter((id) => named.has(id))).toEqual([]);
    expect(never.filter((id) => !("leftOut" in coverage[id as keyof typeof coverage]))).toEqual([]);
  });
});
