import { describe, expect, it } from "vitest";
import { conflictReasons, errorDetailSchemas, forbiddenReasons, notFoundReasons, rollbackReasons, uploadUnsafeReasons, validationReasons } from "@onenomad/schema/error-details";
import { apiError, detailOf, errorCodes } from "@onenomad/schema/errors";
import { generateOpenApi } from "@onenomad/schema/openapi";
import { routeList } from "@onenomad/schema/routes/registry";

describe("declared errors", () => {
  it("declares forbidden on every route that needs a sign-in or changes something", () => {
    // A role, a token that is not allowed here, and the cross-site check on any request that carries a cookie can all refuse with forbidden.
    for (const r of routeList) {
      const can = r.access.kind !== "public" || r.stateChanging;
      expect(r.errors.includes("forbidden"), `${r.operationId} (${r.access.kind}, ${r.method})`).toBe(can);
    }
    expect(routeList.find((r) => r.operationId === "authSignIn")!.errors).toContain("forbidden");
  });

  it("declares only codes that exist", () => {
    for (const r of routeList) for (const c of r.errors) expect(errorCodes).toContain(c);
  });
});

describe("error details", () => {
  it("gives every code with a registered shape a detail that reads back through the registry", () => {
    const samples = {
      missing_scope: { scope: "delete" },
      forbidden: { reason: "elevated_scope", needs: "admin", scopes: ["delete"] },
      not_found: { reason: "upload_not_found", uploadId: "upl_x" },
      validation_failed: { reason: "invalid_request", issues: [{ in: "body", path: "name", message: "required" }] },
      conflict: { reason: "deployment_ended", status: "live" },
      rate_limited: { retryAfterSeconds: 7 },
      two_factor_required: { challenge: "c" },
      two_factor_locked: { retryAfterSeconds: 900 },
      upload_unsafe: { reason: "link_outside", path: "a", target: "../b" },
      rollback_target_unusable: { reason: "did_not_start", failureReason: "x", lastLines: ["y"], logsHidden: false },
      internal: { cause: "ENOSPC" },
    } as const;
    expect(Object.keys(samples).sort()).toEqual(Object.keys(errorDetailSchemas).sort());
    for (const [code, detail] of Object.entries(samples)) {
      const e = (apiError as (c: string, d?: unknown) => ReturnType<typeof apiError>)(code, detail);
      expect(detailOf(e, code as keyof typeof samples), code).toMatchObject(detail);
    }
  });

  it("reads a reason it does not know, and refuses a detail of the wrong type or another code", () => {
    const e = { code: "conflict", detail: { reason: "a_reason_from_the_future", slug: "x" } };
    expect(detailOf(e, "conflict")?.reason).toBe("a_reason_from_the_future");
    expect(detailOf(e, "forbidden")).toBeUndefined();
    expect(detailOf({ code: "rate_limited", detail: { retryAfterSeconds: "soon" } }, "rate_limited")).toBeUndefined();
    expect(detailOf({ code: "rate_limited" }, "rate_limited")).toBeUndefined();
  });

  it("lists each reason once", () => {
    for (const list of [forbiddenReasons, conflictReasons, notFoundReasons, validationReasons, rollbackReasons, uploadUnsafeReasons]) {
      expect(new Set(list).size).toBe(list.length);
    }
  });

  it("words a forbidden refusal by its reason, so a token is never sent to ask a project admin when a person must act", () => {
    const person = apiError("forbidden", { reason: "person_only", needs: "person" });
    expect(person.hint).toContain("signed in to the dashboard");
    expect(person.hint).not.toContain("project admin");
    expect(apiError("forbidden", { reason: "owner_only", needs: "owner" }).hint).toContain("Ask the owner");
    expect(apiError("forbidden", { reason: "role_too_low", needs: "admin" }).hint).toContain("admin role");
  });
});

describe("the OpenAPI document publishes error details", () => {
  const doc = generateOpenApi() as unknown as {
    components: { schemas: Record<string, { properties: Record<string, { "x-known-values"?: string[] }> }> };
    "x-error-details": Record<string, string>;
    paths: Record<string, Record<string, { responses: Record<string, { description: string }> }>>;
  };

  it("has a named component per code that has a detail, with the reasons listed", () => {
    expect(Object.keys(doc["x-error-details"]).sort()).toEqual(Object.keys(errorDetailSchemas).sort());
    expect(doc["x-error-details"].conflict).toBe("#/components/schemas/ConflictDetail");
    expect(doc.components.schemas.ConflictDetail!.properties.reason!["x-known-values"]).toContain("slug_taken");
    expect(doc.components.schemas.RollbackTargetUnusableDetail!.properties.reason!["x-known-values"]).toContain("did_not_start");
    expect(doc.components.schemas.RateLimitedDetail).toBeDefined();
  });

  it("says which detail goes with the error answers of a route", () => {
    const op = doc.paths["/v1/projects/{project}/apps/{app}/rollback"]!.post!;
    expect(op.responses["409"]!.description).toContain("RollbackTargetUnusableDetail");
    expect(op.responses["403"]!.description).toContain("ForbiddenDetail");
  });
});
