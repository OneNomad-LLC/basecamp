import { beforeEach, describe, expect, it } from "vitest";
import { fillPath } from "@nomad-deploy/schema/routes/define";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { revokeSession } from "../src/auth/sessions.ts";
import { revokeToken } from "../src/auth/tokens.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// A10: a stream is authorised when it opens. It is checked again on every heartbeat, so a revoked token or a signed-out
// session stops receiving log lines within one heartbeat instead of for as long as the connection stays open.
const t = withTestApp({ config: { sseHeartbeatMs: 40 } });
let base: string | undefined;
beforeEach(() => t.reset());

/** Reads until the server closes the response, or `ms` pass. */
async function closesWithin(res: Response, ms: number): Promise<{ closed: boolean; text: string }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([reader.read(), new Promise<"timeout">((r) => setTimeout(() => r("timeout"), Math.max(1, deadline - Date.now())))]);
      if (next === "timeout") return { closed: false, text };
      if (next.done) return { closed: true, text };
      text += decoder.decode(next.value, { stream: true });
    }
    return { closed: false, text };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function openStream(as: Credentials) {
  base ??= await t.listen();
  const s = await seedDeployable(t.db, as.organisationId);
  // Still building: its log stays open, so the stream has no reason to end by itself.
  const d = await seedDeployment(t.db, s, as.userId, { status: "building" });
  const url = base + fillPath(routes.deploymentsLogsStream.path, { deployment: d.id });
  const res = await fetch(url, { headers: { ...as.headers, accept: "text/event-stream" } });
  expect(res.status).toBe(200);
  return res;
}

describe("a log stream that is open", () => {
  it("keeps flowing while the caller's access stands", async () => {
    const owner = await t.signedInOwner();
    const res = await openStream(owner);
    expect((await closesWithin(res, 500)).closed).toBe(false);
  });

  it("is closed, with a final comment, once the token that opened it is revoked", async () => {
    const owner = await t.signedInOwner();
    const token = await t.tokenFor(owner);
    const res = await openStream(token);
    await revokeToken(t.db, { tokenId: token.tokenId, userId: owner.userId, organisationId: owner.organisationId });
    const r = await closesWithin(res, 3000);
    expect(r.closed).toBe(true);
    expect(r.text).toContain(": access revoked");
  });

  it("is closed once the session that opened it is signed out", async () => {
    const owner = await t.signedInOwner();
    const res = await openStream(owner);
    await revokeSession(t.db, owner.cookie.split("=")[1]!);
    expect((await closesWithin(res, 3000)).closed).toBe(true);
  });

  it("is closed once the token loses the scope it needs", async () => {
    const owner = await t.signedInOwner();
    const token = await t.tokenFor(owner);
    const res = await openStream(token);
    const { token: tokenTable } = await import("../src/db/schema.ts");
    const { eq } = await import("drizzle-orm");
    await t.db.update(tokenTable).set({ scopes: ["deploy"] }).where(eq(tokenTable.id, token.tokenId));
    expect((await closesWithin(res, 3000)).closed).toBe(true);
  });
});
