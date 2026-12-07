import { Writable } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { domain } from "../src/db/schema.ts";
import { createAsk, deriveAskSecret } from "../src/domains/ask.ts";
import { serverLoggerOptions } from "../src/logger.ts";
import { ASK_PATH } from "../src/proxy/caddy.ts";
import { HOUR_MS } from "../src/usage/maths.ts";
import { withTestApp } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";

// The ask endpoint's key is in its query, so no log line may carry the query; and a name that is asked about again is not counted again.

const lines: string[] = [];
const sink = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
const t = withTestApp({ logger: { ...serverLoggerOptions("trace"), stream: sink } });
beforeEach(async () => { await t.reset(); lines.length = 0; });

async function seedWildcard() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId);
  await t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: owner.organisationId, appId: s.app.id, hostname: "*.shop.test", status: "verified", verifiedAt: new Date(), createdAt: new Date() });
}

describe("the ask endpoint's log", () => {
  it("never carries the key, whether the answer is yes, no or not found", async () => {
    await seedWildcard();
    const secret = deriveAskSecret(t.deps.key);
    const yes = await t.app.inject({ method: "GET", url: `${ASK_PATH}?key=${secret}&domain=one.shop.test` });
    const no = await t.app.inject({ method: "GET", url: `${ASK_PATH}?key=${secret}&domain=one.elsewhere.test` });
    const bad = await t.app.inject({ method: "GET", url: `${ASK_PATH}?key=wrong-key-value&domain=one.shop.test` });
    expect([yes.statusCode, no.statusCode, bad.statusCode]).toEqual([200, 403, 404]);
    const log = lines.join("");
    expect(log).toContain(ASK_PATH); // the requests were logged
    expect(log).not.toContain(secret);
    expect(log).not.toContain("wrong-key-value");
    expect(log).not.toContain("key=");
  });
});

describe("the ask limits", () => {
  it("does not count a name that was already allowed", async () => {
    await seedWildcard();
    const ask = createAsk({ db: t.db, clock: () => new Date("2026-12-05T10:00:00.000Z"), windows: [{ max: 2, ms: HOUR_MS }] });
    expect(await ask("a.shop.test")).toEqual({ ok: true });
    expect(await ask("a.shop.test")).toEqual({ ok: true });
    expect(await ask("a.shop.test")).toEqual({ ok: true });
    expect(await ask("b.shop.test")).toEqual({ ok: true });
    expect(await ask("c.shop.test")).toEqual({ ok: false, reason: "limit" });
    expect(await ask("a.shop.test")).toEqual({ ok: true }); // still allowed: it is one of the two
  });
});
