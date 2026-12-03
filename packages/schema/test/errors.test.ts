import { describe, expect, it } from "vitest";
import { ApiException, apiError, apiErrorSchema, errorCodes, isApiError, toApiError } from "../src/errors.ts";

describe("error model", () => {
  it("gives every code a message, a hint, a status and a docs link", () => {
    for (const code of errorCodes) {
      const e = apiError(code, code === "missing_scope" ? { scope: "apps:delete" } : undefined);
      expect(e.message.length).toBeGreaterThan(10);
      expect(e.hint.length).toBeGreaterThan(20);
      expect(e.status).toBeGreaterThanOrEqual(400);
      expect(e.docs).toBe(`/docs/errors/${code}`);
      expect(apiErrorSchema.parse(JSON.parse(JSON.stringify(e)))).toEqual(e);
    }
  });

  it("serialises to stable JSON", () => {
    expect(JSON.stringify(apiError("missing_scope", { scope: "apps:delete" }))).toBe(
      '{"code":"missing_scope","message":"The token does not have the scope this action needs.",' +
        '"hint":"Ask the account owner to add the \\"apps:delete\\" scope to this token, or use a token that has it. An agent should stop and report this rather than retry.",' +
        '"docs":"/docs/errors/missing_scope","status":403,"detail":{"scope":"apps:delete"}}',
    );
  });

  it("carries failing step and log tail for build failures", () => {
    const e = apiError("build_failed", { step: "npm run build", logTail: ["error TS2304"] });
    expect(e.hint).toContain("npm run build");
    expect(e.detail).toEqual({ step: "npm run build", logTail: ["error TS2304"] });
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
    expect(isApiError(JSON.parse(JSON.stringify(apiError("conflict"))))).toBe(true);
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
    const e = apiError("forbidden");
    expect(toApiError(new ApiException(e))).toBe(e);
  });
});
