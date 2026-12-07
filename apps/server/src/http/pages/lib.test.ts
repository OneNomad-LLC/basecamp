import { describe, expect, it } from "vitest";
import { describeError, normaliseCode, parseHashToken, request, safeNext } from "./static/lib.js";

describe("parseHashToken", () => {
  it("reads the token after #", () => {
    expect(parseHashToken("#token=abc_DEF-123")).toBe("abc_DEF-123");
    expect(parseHashToken("token=abc")).toBe("abc");
    expect(parseHashToken("#x=1&token=abc%2B")).toBe("abc+");
  });
  it("is null when there is no usable token", () => {
    for (const h of ["", "#", "#token=", "#token=%20", "#tokens=abc", "#token=%E0%A4%A", "#nottoken=abc"]) {
      expect(parseHashToken(h)).toBeNull();
    }
  });
});

describe("safeNext", () => {
  it("keeps paths on this origin", () => {
    for (const p of ["/", "/cli-login?code=BCDF-GHJK", "/a/b#c", "/%2Fevil.example"]) expect(safeNext(p)).toBe(p);
  });
  it("ignores anything that could leave this origin", () => {
    for (const p of ["//evil.example", "https://evil.example", "/\\evil.example", "/\\/evil", "\\\\evil", "evil.example",
      "javascript:alert(1)", "/a\\b", "/a\nb", "/\t/evil.example", ""]) {
      expect(safeNext(p), JSON.stringify(p)).toBe("/");
    }
    expect(safeNext(null)).toBe("/");
    expect(safeNext(undefined, "/login")).toBe("/login");
  });
});

describe("normaliseCode", () => {
  it("accepts the shape the CLI prints, in any case or spacing", () => {
    expect(normaliseCode("bcdf-ghjk")).toBe("BCDF-GHJK");
    expect(normaliseCode(" BCDF GHJK ")).toBe("BCDF-GHJK");
  });
  it("rejects other shapes", () => {
    for (const c of ["", "BCDF", "BCDF-GHJK1", "<script>", "BCDF-GHJ!"]) expect(normaliseCode(c)).toBeNull();
  });
});

const reply = (status: number, body: unknown) => async () =>
  ({ ok: status < 400, status, json: async () => { if (body === undefined) throw new Error("no body"); return body; } });

describe("request", () => {
  it("sends credentials, and a JSON body only when there is one", async () => {
    const seen: RequestInit[] = [];
    const f = async (_u: string, init: RequestInit) => { seen.push(init); return reply(200, { a: 1 })(); };
    expect(await request(f, "POST", "/x", { b: 2 })).toEqual({ ok: true, data: { a: 1 } });
    await request(f, "POST", "/x");
    expect(seen[0]).toMatchObject({ credentials: "same-origin", body: '{"b":2}', headers: { "content-type": "application/json" } });
    expect(seen[1]?.body).toBeUndefined();
    expect(seen[1]?.headers).toEqual({});
  });
  it("passes the API error model through", async () => {
    const error = { code: "rate_limited", message: "Too many requests.", hint: "Wait 30 seconds, then try again." };
    expect(await request(reply(429, error), "POST", "/x", {})).toEqual({ ok: false, error });
  });
  it("turns a network failure and a non-API answer into errors, without throwing", async () => {
    const down = await request(async () => { throw new TypeError("fetch failed"); }, "GET", "/x");
    expect(down).toMatchObject({ ok: false, error: { code: "network" } });
    const odd = await request(reply(502, undefined), "GET", "/x");
    expect(odd).toMatchObject({ ok: false, error: { code: "unexpected" } });
    expect((odd as { error: { message: string } }).error.message).toContain("502");
  });
});

describe("describeError", () => {
  const fields = ["email", "password"];
  it("puts validation issues next to their fields", () => {
    const d = describeError({
      code: "validation_failed", message: "The request is not valid.", hint: "Fix the fields.",
      detail: { issues: [{ in: "body", path: "email", message: "Invalid email address" }, { in: "body", path: "password", message: "Too short" }] },
    }, fields);
    expect(d).toEqual({ code: "validation_failed", fields: { email: "Invalid email address", password: "Too short" }, form: null });
  });
  it("uses detail.field for the password rule", () => {
    const d = describeError({
      code: "validation_failed", message: "The password must be 12 to 256 characters long.", hint: "Choose a longer one.",
      detail: { field: "password" },
    }, fields);
    expect(d.fields.password).toBe("The password must be 12 to 256 characters long. Choose a longer one.");
    expect(d.form).toBeNull();
  });
  it("shows an issue for an unknown field, and any other error, on the form with its hint", () => {
    const stray = describeError({ code: "validation_failed", message: "Bad.", hint: "Fix it.", detail: { issues: [{ path: "setupToken", message: "x" }] } }, fields);
    expect(stray).toMatchObject({ fields: {}, form: "Bad. Fix it." });
    const limited = describeError({ code: "rate_limited", message: "Too many requests.", hint: "Wait 42 seconds, then try again." }, fields);
    expect(limited.form).toBe("Too many requests. Wait 42 seconds, then try again.");
    expect(describeError(undefined, fields).form).toBeTruthy();
  });
});
