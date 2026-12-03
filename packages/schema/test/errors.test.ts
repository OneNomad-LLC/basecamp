import { describe, expect, it } from "vitest";
import type { ApiError } from "../src/errors.ts";
import { ApiException, apiError, apiErrorSchema, errorCodes, isApiError, toApiError } from "../src/errors.ts";

const sampleDetail: Record<string, unknown> = {
  missing_scope: { scope: "delete" }, forbidden: { reason: "owner_only", needs: "owner" }, validation_failed: { reason: "invalid_request" }, conflict: { reason: "slug_taken" },
  rate_limited: { retryAfterSeconds: 5 }, upload_unsafe: { reason: "not_gzip" }, rollback_target_unusable: { reason: "no_previous" },
};

describe("error model", () => {
  it("gives every code a message, a hint, a status and a docs link", () => {
    for (const code of errorCodes) {
      const e = (apiError as (c: string, d?: unknown) => ApiError)(code, sampleDetail[code]);
      expect(e.message.length).toBeGreaterThan(10);
      expect(e.hint.length).toBeGreaterThan(20);
      expect(e.status).toBeGreaterThanOrEqual(400);
      expect(e.docs).toBe(`/docs/errors/${code}`);
      expect(apiErrorSchema.parse(JSON.parse(JSON.stringify(e)))).toEqual(e);
    }
  });

  it("serialises to stable JSON", () => {
    expect(JSON.stringify(apiError("missing_scope", { scope: "delete" }))).toBe(
      '{"code":"missing_scope","message":"The token does not have the scope this action needs.",' +
        '"hint":"Ask the account owner to add the \\"delete\\" scope to this token, or use a token that has it. An agent should stop and report this rather than retry.",' +
        '"docs":"/docs/errors/missing_scope","status":403,"detail":{"scope":"delete"}}',
    );
  });

  it("carries failing step and log tail for build failures", () => {
    const e = apiError("build_failed", { step: "npm run build" });
    expect(e.hint).toContain("npm run build");
    expect(e.detail).toEqual({ step: "npm run build" });
  });

  it("lets callers override message and hint", () => {
    const e = apiError("not_found", undefined, { message: "No app called web.", hint: "Run `nd apps list`." });
    expect(e).toMatchObject({ message: "No app called web.", hint: "Run `nd apps list`." });
  });

  it("does not send a reader with a bad token to `nd tokens create`, which the server refuses to tokens", () => {
    const hint = apiError("token_invalid").hint;
    expect(hint).toContain("nd-admin token create --name <name>");
    expect(hint).not.toContain("tokens create");
  });

  it("recognises serialised errors", () => {
    expect(isApiError(JSON.parse(JSON.stringify(apiError("conflict", { reason: "slug_taken" }))))).toBe(true);
    expect(isApiError({ code: "nope" })).toBe(false);
    expect(isApiError(new Error("x"))).toBe(false);
  });

  it("turns unknown thrown values into a clean internal error", () => {
    const leaky = new Error("connect ECONNREFUSED postgres://u:secret@db:5432 at /srv/app/db.ts");
    for (const thrown of [leaky, "boom", null, { password: "x" }]) {
      const out = toApiError(thrown);
      expect(out).toEqual(apiError("internal"));
      expect(JSON.stringify(out)).not.toMatch(/secret|\/srv|ECONNREFUSED|password/);
    }
  });

  it("passes an ApiException through", () => {
    const e = apiError("forbidden", { reason: "owner_only" });
    expect(toApiError(new ApiException(e))).toBe(e);
  });
});
