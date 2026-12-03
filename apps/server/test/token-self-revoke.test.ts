import { beforeEach, describe, expect, it } from "vitest";
import { tokenSchema } from "@nomad-deploy/schema/entities/token";
import { dryRunPlanSchema } from "@nomad-deploy/schema/routes/define";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { auditEvent, token } from "../src/db/schema.ts";
import { seedProject } from "./db.ts";
import { withTestApp, type Credentials } from "./app.ts";

// C13: a token can end its own access, and nothing else. `nd logout` uses it.

const t = withTestApp();
beforeEach(() => t.reset());

const revokeSelf = (as: Credentials, query: { dryRun?: boolean } = {}) => t.call(routes.tokensRevokeCurrent, { as, query });
const me = (as: Credentials) => t.call(routes.authMe, { as });

describe("tokensRevokeCurrent", () => {
  it("revokes the calling token, which stops working at once, and audits it as the token's own revocation", async () => {
    const owner = await t.signedInOwner();
    const tok = await t.tokenFor(owner, { scopes: ["deploy"] });
    expect((await me(tok)).statusCode).toBe(200);
    const res = await revokeSelf(tok);
    expect(res.statusCode).toBe(200);
    const body = tokenSchema.parse(res.json());
    expect(body.id).toBe(tok.tokenId);
    expect(body.revokedAt).not.toBeNull();
    const refused = await me(tok);
    expect(refused.statusCode).toBe(401);
    expect(refused.json().code).toBe("auth_required"); // a revoked token is as good as none
    const audits = (await t.db.select().from(auditEvent)).filter((a) => a.action === "token.revoke");
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorType: "token", actorTokenId: tok.tokenId, actorUserId: owner.userId, targetType: "token", targetId: tok.tokenId });
    expect(audits[0]!.detail).toMatchObject({ tokenId: tok.tokenId, self: true });
    expect(JSON.stringify(audits[0])).not.toContain(tok.secret);
  });

  it("needs no scope and no project: a token with only logs:read, or limited to one project, can end itself", async () => {
    const owner = await t.signedInOwner();
    const proj = await seedProject(t.db, owner.organisationId);
    const narrow = await t.tokenFor(owner, { scopes: ["logs:read"], projectIds: [proj.id] });
    expect((await revokeSelf(narrow)).statusCode).toBe(200);
  });

  it("ends only the token that asked: the owner's other tokens and the session carry on", async () => {
    const owner = await t.signedInOwner();
    const a = await t.tokenFor(owner, { name: "a" });
    const b = await t.tokenFor(owner, { name: "b" });
    await revokeSelf(a);
    expect((await me(b)).statusCode).toBe(200);
    expect((await me(owner)).statusCode).toBe(200);
    const rows = await t.db.select().from(token);
    expect(rows.filter((r) => r.revokedAt !== null).map((r) => r.id)).toEqual([a.tokenId]);
  });

  it("refuses a browser session, and says to sign out instead", async () => {
    const owner = await t.signedInOwner();
    const res = await revokeSelf(owner);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "forbidden", detail: { reason: "token_only", needs: "token" } });
    expect(res.json().hint).toContain("sign-out");
    expect((await t.db.select().from(token)).every((r) => r.revokedAt === null)).toBe(true);
  });

  it("refuses a caller who is not signed in", async () => {
    const res = await t.call(routes.tokensRevokeCurrent, {});
    expect(res.statusCode).toBe(401);
  });

  it("answers a dry run with a plan and changes nothing", async () => {
    const owner = await t.signedInOwner();
    const tok = await t.tokenFor(owner);
    const res = await revokeSelf(tok, { dryRun: true });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo[0]).toMatchObject({ action: "revoke token", target: tok.tokenId });
    expect((await me(tok)).statusCode).toBe(200);
  });
});

describe("the token-management routes are still for people, and say so", () => {
  it("refuses a token on create, list and revoke with the 'needs a person' hint, not 'ask a project admin'", async () => {
    const owner = await t.signedInOwner();
    const tok = await t.tokenFor(owner);
    const other = await t.tokenFor(owner, { name: "other" });
    const replies = [
      await t.call(routes.tokensCreate, { as: tok, body: { name: "x" } as never }),
      await t.call(routes.tokensList, { as: tok }),
      await t.call(routes.tokensRevoke, { as: tok, params: { token: other.tokenId } as never }),
    ];
    for (const res of replies) {
      expect(res.statusCode).toBe(403);
      const e = res.json();
      expect(e.detail).toMatchObject({ reason: "person_only", needs: "person" });
      expect(e.hint).toContain("signed in to the dashboard");
      expect(e.hint).not.toContain("project admin");
    }
  });
});
