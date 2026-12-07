import { Validator } from "@seriousme/openapi-schema-validator";
import { describe, expect, it } from "vitest";
import { sessionCookieName } from "@onenomad/schema/brand";
import { generateOpenApi } from "@onenomad/schema/openapi";
import { routeList } from "@onenomad/schema/routes/registry";

// C6: what a third party needs to generate a working client from the document.

type Schema = { $ref?: string; anyOf?: Schema[]; oneOf?: Schema[]; type?: string; format?: string; pattern?: string; description?: string; properties?: Record<string, Schema>; items?: Schema };
type Op = {
  operationId: string;
  description: string;
  parameters?: { name: string; in: string; description?: string; schema: Schema }[];
  responses: Record<string, { description: string; content?: Record<string, { schema: Schema }> }>;
  "x-dry-run"?: { query: string; status: number; schema: string };
};
const doc = generateOpenApi("1.0.0") as unknown as {
  paths: Record<string, Record<string, Op>>;
  components: { schemas: Record<string, Schema>; securitySchemes: Record<string, { name?: string; in?: string }> };
};
const ops = Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item).map(([method, op]) => ({ path, method, op })));
const byId = (id: string) => ops.find((o) => o.op.operationId === id)!.op;
const jsonOf = (op: Op, status: string) => op.responses[status]?.content?.["application/json"]?.schema;

describe("the document", () => {
  it("is valid OpenAPI 3.1", async () => {
    const r = await new Validator().validate(JSON.parse(JSON.stringify(doc)));
    expect(r.errors ?? "").toBe("");
    expect(r.valid).toBe(true);
  });

  it("stays valid with the role, command and tool of each route written in", async () => {
    const withExtras = generateOpenApi("1.0.0", { appsList: { role: "viewer", cli: ["camp apps list"], mcp: ["list_apps"] } });
    expect((withExtras.paths as Record<string, Record<string, Record<string, unknown>>>)["/v1/projects/{project}/apps"]!.get).toMatchObject({ "x-role": "viewer", "x-cli": ["camp apps list"], "x-mcp": ["list_apps"] });
    const r = await new Validator().validate(JSON.parse(JSON.stringify(withExtras)));
    expect(r.valid).toBe(true);
  });

  it("names the session cookie as the server sets it, from one constant", () => {
    expect(sessionCookieName).toBe("camp_session");
    expect(doc.components.securitySchemes.sessionCookie).toMatchObject({ type: "apiKey", in: "cookie", name: sessionCookieName });
    expect(generateOpenApi("1.0.0", {}, "__Host-camp_session").components!.securitySchemes!.sessionCookie).toMatchObject({ name: "__Host-camp_session" }); // what an https server passes
  });

  it("has a named component for every entity and for the error, and the operations point at them", () => {
    for (const name of ["ApiError", "Project", "App", "AppUpdated", "Deployment", "DeploymentFailure", "DeploymentStep", "RolledBackDeployment", "Token", "TokenCreated", "TokenListItem", "User", "SourceUpload", "LogLine", "DryRunPlan", "CreateProjectInput", "CreateAppInput", "UpdateAppInput", "CreateTokenInput", "ProjectPage", "AppPage", "DeploymentPage", "TokenListItemPage"]) {
      expect(doc.components.schemas[name], name).toBeDefined();
    }
    expect(jsonOf(byId("projectsCreate"), "201")).toEqual({ $ref: "#/components/schemas/Project" });
    expect(jsonOf(byId("deploymentsGet"), "200")).toEqual({ $ref: "#/components/schemas/Deployment" });
    expect(jsonOf(byId("appsRollback"), "200")?.anyOf?.map((s) => s.$ref)).toEqual(["#/components/schemas/RolledBackDeployment", "#/components/schemas/DryRunPlan"]);
    expect(jsonOf(byId("deploymentsList"), "200")).toEqual({ $ref: "#/components/schemas/DeploymentPage" });
    for (const { op } of ops) {
      for (const [status, res] of Object.entries(op.responses)) {
        if (Number(status) >= 400) expect(res.content?.["application/json"]?.schema, `${op.operationId} ${status}`).toEqual({ $ref: "#/components/schemas/ApiError" });
      }
    }
  });

  it("does not inline an entity where a component exists: Deployment is defined once", () => {
    const text = JSON.stringify(doc.paths);
    expect(text).not.toContain('"environmentKind"'); // the properties live in components, not in the paths
    expect(JSON.stringify(doc.components.schemas.Deployment)).toContain("environmentKind");
  });

  it("tells a dry-run plan from the normal answer", () => {
    for (const r of routeList) {
      const op = byId(r.operationId);
      if (!r.stateChanging) {
        expect(op["x-dry-run"], r.operationId).toBeUndefined();
        continue;
      }
      expect(op["x-dry-run"], r.operationId).toEqual({ query: "dryRun", status: 200, schema: "#/components/schemas/DryRunPlan" });
      expect(op.description, r.operationId).toContain("DryRunPlan");
      if (r.successStatus === 200) {
        // One status, two bodies: the plan has a literal `dryRun: true` that no normal answer has.
        const refs = jsonOf(op, "200")?.anyOf?.map((s) => s.$ref);
        expect(refs, r.operationId).toContain("#/components/schemas/DryRunPlan");
      } else {
        // The normal answer has its own status, so the 200 is the plan alone.
        expect(jsonOf(op, "200"), r.operationId).toEqual({ $ref: "#/components/schemas/DryRunPlan" });
        expect(op.responses[String(r.successStatus)], r.operationId).toBeDefined();
      }
    }
    expect(doc.components.schemas.DryRunPlan!.properties!.dryRun).toMatchObject({ type: "boolean", enum: [true] });
  });

  it("describes every query parameter, including the log `since` and the paging ones", () => {
    for (const { op } of ops) for (const p of op.parameters ?? []) expect(p.description, `${op.operationId} ${p.name}`).toBeTruthy();
    const since = byId("deploymentsLogs").parameters!.find((p) => p.name === "since")!;
    expect(since.description).toContain("UTC");
    expect(byId("projectsList").parameters!.find((p) => p.name === "cursor")!.description).toContain("nextCursor");
    expect(byId("projectsList").parameters!.find((p) => p.name === "limit")!.description).toBeTruthy();
    expect(doc.components.schemas.ProjectPage!.properties!.nextCursor!.description).toContain("null");
  });

  it("fixes every timestamp in a response to UTC with milliseconds, and says so", () => {
    const stamps: Schema[] = [];
    const walk = (s: unknown): void => {
      if (!s || typeof s !== "object") return;
      const o = s as Schema & Record<string, unknown>;
      if (o.format === "date-time") stamps.push(o);
      for (const v of Object.values(o)) walk(v);
    };
    walk(doc.components.schemas);
    expect(stamps.length).toBeGreaterThan(10);
    const input = new Set(["CreateTokenInput"]);
    for (const [name, schema] of Object.entries(doc.components.schemas)) {
      const inner: Schema[] = [];
      const collect = (s: unknown): void => {
        if (!s || typeof s !== "object") return;
        if ((s as Schema).format === "date-time") inner.push(s as Schema);
        for (const v of Object.values(s)) collect(v);
      };
      collect(schema);
      for (const stamp of inner) {
        expect(stamp.description, name).toContain("UTC");
        if (!input.has(name)) {
          expect(stamp.pattern, name).toBeDefined();
          expect(new RegExp(stamp.pattern!).test("2026-12-03T10:00:00.123Z"), name).toBe(true);
          expect(new RegExp(stamp.pattern!).test("2026-12-03T10:00:00Z"), name).toBe(false);
          expect(stamp.description, name).toContain("milliseconds");
        }
      }
    }
  });
});
