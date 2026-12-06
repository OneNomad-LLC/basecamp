import { describe, expect, it } from "vitest";
import { routeList } from "@onenomad/schema/routes/registry";
import { withTestApp } from "./app.ts";

const t = withTestApp();

describe("GET /v1/openapi.json", () => {
  it("answers the API as OpenAPI 3.1 with no sign-in, stamped with the server's version", async () => {
    const res = await t.app.inject({ method: "GET", url: "/v1/openapi.json" });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.info.version).toBe("0.0.0-test");
    expect(Object.values(doc.paths).flatMap((p) => Object.keys(p as object))).toHaveLength(routeList.length);
  });

  it("says, per route, the role it needs and the command and tool that call it", async () => {
    const doc = (await t.app.inject({ method: "GET", url: "/v1/openapi.json" })).json();
    expect(doc.paths["/v1/projects/{project}/apps"].post).toMatchObject({ "x-role": "admin", "x-cli": ["camp apps create"], "x-mcp": ["create_app"], "x-required-scope": "deploy", "x-dry-run": { query: "dryRun" } });
  });
});
