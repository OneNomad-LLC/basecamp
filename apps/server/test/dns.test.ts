import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionListSchema, dnsConnectionSchema, dnsConnectionTestSchema, dnsZoneListSchema } from "@onenomad/schema/entities/dns";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { encrypt } from "../src/crypto.ts";
import { auditEvent, dnsConnection } from "../src/db/schema.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { managedZone } from "../src/domains/managed-dns.ts";
import { fakeCloudflare, fakeDigitalOcean, fakePorkbun, type FakeProvider } from "./dns-fakes.ts";

// DNS connections (task 12.1): connect, test, list with zones, rename, replace the token, disconnect, and the zone list across connections, against local fakes
// of the three providers. The token is in a request and in the encrypted column, and nowhere else.

const t = withTestApp();
beforeEach(() => t.reset());

const DO_TOKEN = "dop_v1_digitalocean_secret_token";
const CF_TOKEN = "cf_secret_api_token_0123456789";
const PB = { apiKey: "pk1_porkbun_api_key_value", secretKey: "sk1_porkbun_secret_key_value" };
const closers: FakeProvider[] = [];
afterEach(async () => { delete t.deps.config.dnsApiUrls; delete t.deps.resolver; await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

async function providers() {
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, { "example.com": [{ type: "A", name: "@", data: "203.0.113.1" }], "shop.dev": [] }));
  const porkbun = up(await fakePorkbun(PB, { "wines.com": { apiAccess: true, records: [] }, "closed.org": { apiAccess: false, records: [] } }));
  const cloudflare = up(await fakeCloudflare(CF_TOKEN, { "cf-site.io": [] }));
  t.deps.config.dnsApiUrls = { digitalocean: digitalocean.url, porkbun: porkbun.url, cloudflare: cloudflare.url };
  return { digitalocean, porkbun, cloudflare };
}

const doCreds = { provider: "digitalocean", token: DO_TOKEN } as const;
const cfCreds = { provider: "cloudflare", token: CF_TOKEN } as const;
const pbCreds = { provider: "porkbun", ...PB } as const;
async function connect(as: Credentials, name: string, credentials: Record<string, unknown>) {
  const res = await t.call(routes.dnsConnectionsCreate, { as, body: { name, credentials } as never });
  expect(res.statusCode, res.body).toBe(201);
  return dnsConnectionSchema.parse(res.json());
}

describe("connect", () => {
  it("connects each provider, lists its zones, and keeps the token out of every answer, audit event and column", async () => {
    await providers();
    const owner = await t.signedInOwner();
    const a = await connect(owner, "droplet", doCreds);
    const b = await connect(owner, "porkbun", pbCreds);
    const c = await connect(owner, "cf", cfCreds);
    expect(a).toMatchObject({ provider: "digitalocean", lastError: null, zones: [{ name: "example.com", writable: true, note: null }, { name: "shop.dev", writable: true, note: null }] });
    expect(b.zones).toEqual([{ name: "wines.com", writable: true, note: null, servedElsewhere: null }, { name: "closed.org", writable: false, note: expect.stringContaining("switch on API Access"), servedElsewhere: null }]);
    expect(c.zones.map((z) => z.name)).toEqual(["cf-site.io"]);

    const listed = (await t.call(routes.dnsConnectionsList, { as: owner })).body;
    expect(dnsConnectionListSchema.parse(JSON.parse(listed)).items.map((x) => x.name)).toEqual(["droplet", "porkbun", "cf"]);
    const everything = [listed, JSON.stringify([a, b, c]), JSON.stringify(await t.db.select().from(auditEvent)), JSON.stringify(await t.db.select().from(dnsConnection))].join("\n");
    for (const secret of [DO_TOKEN, CF_TOKEN, PB.apiKey, PB.secretKey]) expect(everything).not.toContain(secret);
    expect(everything).toContain("dns.connect");
  });

  it("refuses a token the provider refuses, with the provider's reason, and saves nothing", async () => {
    await providers();
    const owner = await t.signedInOwner();
    for (const [credentials, reason] of [
      [{ provider: "digitalocean", token: "not-the-token-0123456789" }, "Unable to authenticate you"],
      [{ provider: "cloudflare", token: "not-the-token-0123456789" }, "Invalid access token"],
      [{ provider: "porkbun", apiKey: PB.apiKey, secretKey: "sk1_wrong_secret_value" }, "Invalid API key. (001)"],
    ] as const) {
      const res = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name: "bad", credentials } as never });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain(reason);
      expect(res.body).not.toMatch(/not-the-token|sk1_wrong_secret/);
    }
    expect(await t.db.select().from(dnsConnection)).toHaveLength(0);
  });

  it("refuses a zone that another connection reaches, a name already taken, and does nothing on a dry run", async () => {
    const p = await providers();
    const owner = await t.signedInOwner();
    await connect(owner, "droplet", doCreds);
    // A second connection to the same account reaches the same zones.
    const again = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name: "droplet-2", credentials: doCreds } as never });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "conflict", detail: { reason: "dns_zone_in_two_connections" } });
    expect(again.body).toContain("example.com");
    expect(again.body).toContain("droplet");
    const taken = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name: "droplet", credentials: cfCreds } as never });
    expect(taken.json()).toMatchObject({ code: "conflict", detail: { reason: "dns_name_taken" } });
    const before = p.cloudflare.seen.length;
    const dry = await t.call(routes.dnsConnectionsCreate, { as: owner, query: { dryRun: true }, body: { name: "cf", credentials: cfCreds } as never });
    expect(dry.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(dry.json()).wouldDo[0]!.action).toBe("connect DNS provider");
    expect(p.cloudflare.seen.length).toBeGreaterThan(before); // the token is checked, a read
    expect(p.cloudflare.seen.every((s) => s.method === "GET")).toBe(true);
    expect(await t.db.select().from(dnsConnection)).toHaveLength(1);
  });

  it("marks a zone whose nameservers are another provider's, which then neither clashes with that provider's connection nor gets records made for domains", async () => {
    const porkbun = up(await fakePorkbun(PB, { "wines.com": { apiAccess: true, records: [] }, "served.dev": { apiAccess: true, records: [] }, "unknown.io": { apiAccess: false, records: [] } }));
    const cloudflare = up(await fakeCloudflare(CF_TOKEN, { "served.dev": [] }));
    t.deps.config.dnsApiUrls = { porkbun: porkbun.url, cloudflare: cloudflare.url };
    // Registered at Porkbun, served by Cloudflare: served.dev. Porkbun's own: wines.com. A lookup that fails says nothing: unknown.io.
    const ns: Record<string, string[]> = { "wines.com": ["curitiba.ns.porkbun.com"], "served.dev": ["Pedro.NS.Cloudflare.com.", "kelly.ns.cloudflare.com"] };
    t.deps.resolver = { resolve4: async () => [], resolveCname: async () => [], resolveNs: async (n) => { if (!ns[n]) throw Object.assign(new Error("no"), { code: "ESERVFAIL" }); return ns[n]; } };
    const owner = await t.signedInOwner();

    const pb = await connect(owner, "porkbun", pbCreds);
    expect(pb.zones.find((z) => z.name === "wines.com")).toEqual({ name: "wines.com", writable: true, note: null, servedElsewhere: null });
    expect(pb.zones.find((z) => z.name === "unknown.io")).toMatchObject({ writable: false, servedElsewhere: null });
    const served = pb.zones.find((z) => z.name === "served.dev")!;
    expect(served).toMatchObject({ writable: true, servedElsewhere: "kelly.ns.cloudflare.com, pedro.ns.cloudflare.com" });
    expect(served.note).toBe("DNS for served.dev is answered by kelly.ns.cloudflare.com, pedro.ns.cloudflare.com, not Porkbun, so a change made here is not seen until its nameservers point to Porkbun.");

    // Cloudflare answers for served.dev, so connecting it is not a clash; the zone list and the records routes use Cloudflare's copy, with nothing to report.
    const cf = await connect(owner, "cf", cfCreds);
    expect(cf.zones).toEqual([{ name: "served.dev", writable: true, note: null, servedElsewhere: null }]);
    const zones = dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner })).json());
    expect(zones.items.filter((z) => z.name === "served.dev").map((z) => z.connection.name)).toEqual(["cf"]);
    expect(zones.problems).toEqual([]);
    const records = await t.call(routes.dnsRecordsList, { as: owner, params: { zone: "served.dev" } });
    expect(records.json()).toMatchObject({ zone: { connection: { name: "cf" }, servedElsewhere: null } });

    // A domain in it gets its record from the provider that answers, never the other.
    const rows = await t.db.select().from(dnsConnection);
    expect(managedZone(rows, "shop.served.dev")?.conn.name).toBe("cf");
    expect(managedZone(rows.filter((r) => r.name === "porkbun"), "shop.served.dev")).toBeNull();
  });

  it("lets only one of two connections made at once reach a zone", async () => {
    await providers();
    const owner = await t.signedInOwner();
    const made = await Promise.all(["one", "two"].map((name) => t.call(routes.dnsConnectionsCreate, { as: owner, body: { name, credentials: doCreds } as never })));
    expect(made.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await t.db.select().from(dnsConnection)).toHaveLength(1);
  });

  it("is the owner's alone", async () => {
    await providers();
    const owner = await t.signedInOwner();
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    for (const res of [
      await t.call(routes.dnsConnectionsList, { as: member }),
      await t.call(routes.dnsConnectionsCreate, { as: member, body: { name: "x", credentials: doCreds } as never }),
      await t.call(routes.dnsZonesList, { as: member }),
    ]) expect(res.statusCode).toBe(403);
    expect(await t.db.select().from(dnsConnection)).toHaveLength(0);
  });
});

describe("change and test", () => {
  it("renames a connection, replaces its token after checking it, and refuses a token of another provider or one that reaches another connection's zone", async () => {
    const p = await providers();
    const owner = await t.signedInOwner();
    await connect(owner, "droplet", doCreds);
    await connect(owner, "cf", cfCreds);
    const renamed = await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "droplet" }, body: { name: "do-main" } });
    expect(dnsConnectionSchema.parse(renamed.json()).name).toBe("do-main");
    expect((await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "do-main" }, body: { name: "cf" } })).json()).toMatchObject({ detail: { reason: "dns_name_taken" } });

    const bad = await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "do-main" }, body: { credentials: { provider: "digitalocean" as const, token: "revoked-token-0123456789" } } });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toContain("Unable to authenticate you");
    const other = await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "do-main" }, body: { credentials: cfCreds } });
    expect(other.statusCode).toBe(400);
    expect(other.body).toContain("same provider");
    // The old token still works: nothing was replaced.
    expect(dnsConnectionTestSchema.parse((await t.call(routes.dnsConnectionsTest, { as: owner, params: { connection: "do-main" } })).json()).ok).toBe(true);

    // A new token for the same account is accepted; its zones are read again.
    p.digitalocean.zones.set("new-zone.net", []);
    const replaced = await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "do-main" }, body: { credentials: doCreds } });
    expect(dnsConnectionSchema.parse(replaced.json()).zones.map((z) => z.name)).toContain("new-zone.net");
    const audit = JSON.stringify(await t.db.select().from(auditEvent));
    expect(audit).toContain("dns.update");
    expect(audit).not.toContain(DO_TOKEN);

    // The Cloudflare account gains a zone the DigitalOcean connection already reaches: replacing its token is refused.
    p.cloudflare.zones.set("zone-x", []);
    p.cloudflare.ids.set("example.com", "zone-x");
    const clash = await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "cf" }, body: { credentials: cfCreds } });
    expect(clash.json()).toMatchObject({ detail: { reason: "dns_zone_in_two_connections" } });
  });

  it("tests a token: ok with its zones, or not ok with the provider's reason once it is revoked, and ok again after it is replaced", async () => {
    await providers();
    const owner = await t.signedInOwner();
    await connect(owner, "cf", cfCreds);
    const ok = dnsConnectionTestSchema.parse((await t.call(routes.dnsConnectionsTest, { as: owner, params: { connection: "cf" } })).json());
    expect(ok).toEqual({ ok: true, error: null, zones: [{ name: "cf-site.io", writable: true, note: null, servedElsewhere: null }] });

    await t.db.update(dnsConnection).set({ credentials: encrypt(JSON.stringify({ provider: "cloudflare", token: "revoked-token-0123456789" }), t.deps.key) });
    const failed = await t.call(routes.dnsConnectionsTest, { as: owner, params: { connection: "cf" } });
    expect(failed.statusCode).toBe(200);
    expect(dnsConnectionTestSchema.parse(failed.json())).toMatchObject({ ok: false, error: "Cloudflare did not accept the token: Invalid access token", zones: [{ name: "cf-site.io" }] });
    expect(failed.body).not.toContain("revoked-token");
    const [row] = await t.db.select().from(dnsConnection);
    expect(row!.lastError).toBe("Cloudflare did not accept the token: Invalid access token");
    expect(dnsConnectionListSchema.parse((await t.call(routes.dnsConnectionsList, { as: owner })).json()).items[0]!.lastError).toContain("Invalid access token");

    expect((await t.call(routes.dnsConnectionsUpdate, { as: owner, params: { connection: "cf" }, body: { credentials: cfCreds } })).statusCode).toBe(200);
    expect(dnsConnectionTestSchema.parse((await t.call(routes.dnsConnectionsTest, { as: owner, params: { connection: "cf" } })).json()).ok).toBe(true);
    expect((await t.db.select().from(dnsConnection))[0]!.lastError).toBeNull();
  });

  it("disconnects without touching the provider, and plans it on a dry run", async () => {
    const p = await providers();
    const owner = await t.signedInOwner();
    const c = await connect(owner, "droplet", doCreds);
    const writes = () => p.digitalocean.seen.filter((s) => s.method !== "GET").length;
    const dry = await t.call(routes.dnsConnectionsDelete, { as: owner, params: { connection: "droplet" }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(dry.json()).summary).toContain("Every record stays at DigitalOcean");
    expect(await t.db.select().from(dnsConnection)).toHaveLength(1);
    const res = await t.call(routes.dnsConnectionsDelete, { as: owner, params: { connection: c.id } });
    expect(res.json()).toEqual({ id: c.id, deleted: true });
    expect(await t.db.select().from(dnsConnection)).toHaveLength(0);
    expect(writes()).toBe(0);
    expect(p.digitalocean.zones.get("example.com")).toHaveLength(1);
    expect(JSON.stringify(await t.db.select().from(auditEvent))).toContain("dns.disconnect");
    expect((await t.call(routes.dnsConnectionsDelete, { as: owner, params: { connection: "droplet" } })).statusCode).toBe(404);
  });
});

describe("zones", () => {
  it("lists the zones of every connection with their provider, says which Porkbun domains are closed, and names a connection it could not ask", async () => {
    await providers();
    const owner = await t.signedInOwner();
    expect(dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner })).json())).toEqual({ items: [], problems: [] });
    await connect(owner, "droplet", doCreds);
    await connect(owner, "porkbun", pbCreds);
    await connect(owner, "cf", cfCreds);
    const zones = dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner })).json());
    expect(zones.items.map((z) => `${z.name} ${z.provider} ${z.connection.name} ${z.writable}`)).toEqual([
      "cf-site.io cloudflare cf true", "closed.org porkbun porkbun false", "example.com digitalocean droplet true", "shop.dev digitalocean droplet true", "wines.com porkbun porkbun true",
    ]);
    expect(zones.items.find((z) => z.name === "closed.org")!.note).toContain("API Access");

    // The list is what the connections reached when last checked, so a revoked token shows only when the providers are asked again.
    await t.db.update(dnsConnection).set({ credentials: encrypt(JSON.stringify({ provider: "digitalocean", token: "revoked-token-0123456789" }), t.deps.key) }).where(eq(dnsConnection.name, "droplet"));
    const cached = dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner })).json());
    expect(cached).toEqual(zones);

    // Asked again (refresh), a revoked token takes only its own zones out, and says so; the answer is kept.
    const after = dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner, query: { refresh: true } })).json());
    expect(after.items.map((z) => z.name)).toEqual(["cf-site.io", "closed.org", "wines.com"]);
    expect(after.problems).toEqual([{ connection: "droplet", error: "DigitalOcean did not accept the token: Unable to authenticate you" }]);
    expect(dnsZoneListSchema.parse((await t.call(routes.dnsZonesList, { as: owner })).json())).toEqual(after);
  });
});
