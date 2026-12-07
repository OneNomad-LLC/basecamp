import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionSchema, dnsRecordListSchema, dnsRecordSchema } from "@onenomad/schema/entities/dns";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, domain } from "../src/db/schema.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { fakeCloudflare, fakeDigitalOcean, fakePorkbun, type FakeProvider } from "./dns-fakes.ts";

// DNS records (task 12.2): list, add, change and delete through the API against the fake providers, the checks that refuse a value before any call, the
// read-only records, the app domains that use a name, and the audit events.

const t = withTestApp();
beforeEach(() => t.reset());

const DO_TOKEN = "dop_v1_digitalocean_secret_token";
const CF_TOKEN = "cf_secret_api_token_0123456789";
const PB = { apiKey: "pk1_porkbun_api_key_value", secretKey: "sk1_porkbun_secret_key_value" };
const closers: FakeProvider[] = [];
afterEach(async () => { delete t.deps.config.dnsApiUrls; await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

async function setup() {
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, { "example.com": [
    { type: "NS", name: "@", data: "ns1.digitalocean.com.", ttl: 1800 }, { type: "A", name: "@", data: "203.0.113.1" }, { type: "A", name: "www", data: "203.0.113.1" },
    { type: "CNAME", name: "docs", data: "example.github.io." }, { type: "MX", name: "@", data: "mail.example.com.", priority: 10 }, { type: "TXT", name: "@", data: "v=spf1 -all" },
  ] }));
  const porkbun = up(await fakePorkbun(PB, { "wines.com": { apiAccess: true, records: [] }, "closed.org": { apiAccess: false, records: [] } }));
  const cloudflare = up(await fakeCloudflare(CF_TOKEN, { "cf-site.io": [{ type: "A", name: "cf-site.io", content: "198.51.100.7", proxied: true }, { type: "SOA", name: "cf-site.io", content: "ns.cloudflare.com. dns.cloudflare.com. 1 2 3 4 5" }] }));
  t.deps.config.dnsApiUrls = { digitalocean: digitalocean.url, porkbun: porkbun.url, cloudflare: cloudflare.url };
  const owner = await t.signedInOwner();
  for (const [name, credentials] of [["droplet", { provider: "digitalocean", token: DO_TOKEN }], ["porkbun", { provider: "porkbun", ...PB }], ["cf", { provider: "cloudflare", token: CF_TOKEN }]] as const) {
    const res = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name, credentials } as never });
    expect(res.statusCode, res.body).toBe(201);
    dnsConnectionSchema.parse(res.json());
  }
  return { owner, digitalocean, porkbun, cloudflare };
}

const list = async (as: Credentials, zone: string) => dnsRecordListSchema.parse((await t.call(routes.dnsRecordsList, { as, params: { zone } })).json());
const add = (as: Credentials, zone: string, body: Record<string, unknown>, dryRun = false) => t.call(routes.dnsRecordsAdd, { as, params: { zone }, body: body as never, query: { dryRun } });
const change = (as: Credentials, zone: string, record: string, body: Record<string, unknown>, dryRun = false) => t.call(routes.dnsRecordsUpdate, { as, params: { zone, record }, body: body as never, query: { dryRun } });
const remove = (as: Credentials, zone: string, record: string, dryRun = false) => t.call(routes.dnsRecordsRemove, { as, params: { zone, record }, query: { dryRun } });
const writes = (p: FakeProvider) => p.seen.filter((s) => s.method !== "GET").length;

describe("list", () => {
  it("lists a zone's records with their type, value, TTL and priority, the read-only ones marked, and the app domain that uses a name", async () => {
    const { owner } = await setup();
    const s = await seedDeployable(t.db, owner.organisationId);
    await t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: owner.organisationId, appId: s.app.id, hostname: "www.example.com", status: "verified" });
    const res = await list(owner, "example.com");
    expect(res.zone).toMatchObject({ name: "example.com", provider: "digitalocean", writable: true });
    expect(res.items.map((r) => `${r.name} ${r.type} ${r.value}${r.priority === null ? "" : ` ${r.priority}`}`)).toEqual([
      "@ A 203.0.113.1", "@ MX mail.example.com 10", "@ NS ns1.digitalocean.com", "@ TXT v=spf1 -all", "docs CNAME example.github.io", "www A 203.0.113.1",
    ]);
    const www = res.items.find((r) => r.name === "www")!;
    expect(www).toMatchObject({ editable: true, readOnlyReason: null, ttl: 1800, usedBy: { hostname: "www.example.com", app: { slug: "web" }, project: { slug: "proj" } } });
    expect(res.items.find((r) => r.name === "docs")!.usedBy).toBeNull();
    expect(res.items.find((r) => r.type === "NS")).toMatchObject({ editable: false, readOnlyReason: expect.stringContaining("nameservers") });

    const cf = await list(owner, "cf-site.io");
    expect(cf.items.find((r) => r.type === "SOA")).toMatchObject({ editable: false });
    expect(cf.items.find((r) => r.type === "A")).toMatchObject({ editable: true, proxied: true });
  });

  it("answers 404 for a zone no connection reaches, and 403 to anyone but the owner", async () => {
    const { owner } = await setup();
    expect((await t.call(routes.dnsRecordsList, { as: owner, params: { zone: "nope.dev" } })).statusCode).toBe(404);
    const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await t.call(routes.dnsRecordsList, { as: member, params: { zone: "example.com" } })).statusCode).toBe(403);
    expect((await add(member, "example.com", { name: "x", type: "A", value: "203.0.113.9" })).statusCode).toBe(403);
  });
});

describe("add, change and delete", () => {
  it("applies each change at its provider at once, and audits it without any token", async () => {
    const { owner, digitalocean, porkbun, cloudflare } = await setup();

    const a = await add(owner, "example.com", { name: "shop", type: "A", value: "203.0.113.20", ttl: 300 });
    expect(a.statusCode, a.body).toBe(201);
    const made = dnsRecordSchema.parse(a.json());
    expect(made).toMatchObject({ name: "shop", type: "A", value: "203.0.113.20", ttl: 300 });
    expect(digitalocean.zones.get("example.com")!.find((r) => String(r.id) === made.id)).toMatchObject({ name: "shop", data: "203.0.113.20", ttl: 300 });

    const u = await change(owner, "example.com", made.id, { value: "203.0.113.21" });
    expect(u.statusCode, u.body).toBe(200);
    expect(dnsRecordSchema.parse(u.json())).toMatchObject({ value: "203.0.113.21", ttl: 300, name: "shop" });
    expect(digitalocean.zones.get("example.com")!.find((r) => String(r.id) === made.id)!.data).toBe("203.0.113.21");

    const d = await remove(owner, "example.com", made.id);
    expect(d.json()).toEqual({ id: made.id, deleted: true });
    expect(digitalocean.zones.get("example.com")!.some((r) => String(r.id) === made.id)).toBe(false);

    // Porkbun and Cloudflare take the same calls: an MX with its priority, a TXT, an apex record.
    const mx = dnsRecordSchema.parse((await add(owner, "wines.com", { name: "@", type: "MX", value: "Mail.Wines.com.", priority: 20, ttl: 600 })).json());
    expect(mx).toMatchObject({ name: "@", type: "MX", value: "mail.wines.com", priority: 20 });
    expect([...porkbun.zones.get("wines.com")!]).toHaveLength(1);
    const txt = dnsRecordSchema.parse((await add(owner, "cf-site.io", { name: "_dmarc", type: "TXT", value: "v=DMARC1; p=none" })).json());
    expect(txt).toMatchObject({ name: "_dmarc", value: "v=DMARC1; p=none", ttl: null });
    expect(cloudflare.seen.at(-1)!.body).toMatchObject({ type: "TXT", name: "_dmarc.cf-site.io", proxied: false });
    expect((await change(owner, "cf-site.io", txt.id, { ttl: 120 })).statusCode).toBe(200);
    expect((await remove(owner, "cf-site.io", txt.id)).statusCode).toBe(200);

    const events = await t.db.select().from(auditEvent);
    const actions = events.map((e) => e.action).filter((x) => x.startsWith("dns.record"));
    expect(actions).toEqual(expect.arrayContaining(["dns.record_add", "dns.record_update", "dns.record_remove"]));
    const text = JSON.stringify(events);
    for (const secret of [DO_TOKEN, CF_TOKEN, PB.apiKey, PB.secretKey]) expect(text).not.toContain(secret);
    expect(events.find((e) => e.action === "dns.record_update")!.detail).toMatchObject({ zone: "example.com", before: { value: "203.0.113.20" }, record: { value: "203.0.113.21" } });
  });

  it("changes nothing on a dry run, and names the app domain that uses the name", async () => {
    const { owner, digitalocean } = await setup();
    const s = await seedDeployable(t.db, owner.organisationId);
    await t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: owner.organisationId, appId: s.app.id, hostname: "www.example.com", status: "verified" });
    const www = (await list(owner, "example.com")).items.find((r) => r.name === "www")!;
    const before = JSON.stringify([...digitalocean.zones]);
    const plans = [
      await add(owner, "example.com", { name: "new", type: "A", value: "203.0.113.30" }, true),
      await change(owner, "example.com", www.id, { value: "203.0.113.31" }, true),
      await remove(owner, "example.com", www.id, true),
    ].map((r) => { expect(r.statusCode, r.body).toBe(200); return dryRunPlanSchema.parse(r.json()); });
    expect(plans[0]!.summary).toContain("Would add A new.example.com");
    expect(plans[1]!.warnings[0]).toContain("www.example.com is an address of the app Web");
    expect(plans[2]!.warnings[0]).toContain("deleting the record");
    expect(writes(digitalocean)).toBe(0);
    expect(JSON.stringify([...digitalocean.zones])).toBe(before);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("dns.record"))).toHaveLength(0);
  });

  it("refuses an invalid value before any provider call, with the reason", async () => {
    const { owner, digitalocean } = await setup();
    const base = digitalocean.seen.length;
    const cases: [Record<string, unknown>, string][] = [
      [{ name: "a", type: "A", value: "not-an-ip" }, "IPv4"],
      [{ name: "a", type: "A", value: "2001:db8::1" }, "IPv4"],
      [{ name: "a", type: "AAAA", value: "203.0.113.1" }, "IPv6"],
      [{ name: "a", type: "CNAME", value: "203.0.113.1" }, "hostname"],
      [{ name: "a", type: "CNAME", value: "http://x.example/" }, "hostname"],
      [{ name: "a", type: "MX", value: "mail host" }, "hostname"],
      [{ name: "a", type: "NS", value: "-bad-.example.com" }, "hostname"],
      [{ name: "@", type: "CNAME", value: "other.example.net" }, "apex"],
      [{ name: "www.example.com", type: "A", value: "203.0.113.2" }, "relative to the zone"],
      [{ name: "b.", type: "A", value: "203.0.113.2" }, "trailing dot"],
      [{ name: "a b", type: "A", value: "203.0.113.2" }, "labels"],
      [{ name: "a", type: "A", value: "203.0.113.2", ttl: 10 }, "below 30"],
      [{ name: "a", type: "A", value: "203.0.113.2", priority: 5 }, "MX and SRV"],
      [{ name: "a", type: "SRV", value: "oops" }, "weight port target"],
      [{ name: "a", type: "CAA", value: "0 bogus \"x\"" }, "CAA"],
      [{ name: "a", type: "SOA", value: "x" }, ""],
    ];
    for (const [body, why] of cases) {
      const res = await add(owner, "example.com", body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.body).toContain(why);
    }
    expect(digitalocean.seen.slice(base).every((s) => s.method === "GET")).toBe(true); // only the zone's records were read
    expect((await add(owner, "wines.com", { name: "a", type: "A", value: "203.0.113.2", ttl: 60 })).body).toContain("below 600");
    expect((await add(owner, "cf-site.io", { name: "a", type: "A", value: "203.0.113.2", ttl: 30 })).body).toContain("below 60");
    expect((await add(owner, "cf-site.io", { name: "a", type: "A", value: "203.0.113.2", ttl: 1 })).statusCode).toBe(201);
  });

  it("refuses a CNAME beside other records of its name and a record at a CNAME's name, on add and on change", async () => {
    const { owner, digitalocean } = await setup();
    const items = (await list(owner, "example.com")).items;
    const clash = async (res: { statusCode: number; body: string }) => { expect(res.statusCode, res.body).toBe(409); expect(res.body).toContain("dns_record_clash"); };
    await clash(await add(owner, "example.com", { name: "www", type: "CNAME", value: "other.example.net" }));
    await clash(await add(owner, "example.com", { name: "docs", type: "A", value: "203.0.113.5" }));
    await clash(await add(owner, "example.com", { name: "docs", type: "TXT", value: "hello" }));
    await clash(await change(owner, "example.com", items.find((r) => r.name === "www")!.id, { name: "docs" }));
    expect(writes(digitalocean)).toBe(0);
    // A CNAME on a free name, a record changed in place on a CNAME's own name, and a CNAME turned into an A after the clash is gone.
    expect((await add(owner, "example.com", { name: "blog", type: "CNAME", value: "other.example.net", ttl: 300 })).statusCode).toBe(201);
    expect((await change(owner, "example.com", items.find((r) => r.name === "docs")!.id, { value: "other.github.io" })).statusCode).toBe(200);
  });

  it("keeps the apex NS and SOA read-only, and a zone the provider will not let it change", async () => {
    const { owner, digitalocean, cloudflare, porkbun } = await setup();
    const ns = (await list(owner, "example.com")).items.find((r) => r.type === "NS")!;
    const soa = (await list(owner, "cf-site.io")).items.find((r) => r.type === "SOA")!;
    for (const res of [await change(owner, "example.com", ns.id, { value: "ns9.example.net" }), await remove(owner, "example.com", ns.id), await remove(owner, "cf-site.io", soa.id),
      await add(owner, "example.com", { name: "@", type: "NS", value: "ns9.example.net" })]) {
      expect(res.statusCode, res.body).toBe(409);
      expect(res.body).toContain("dns_record_read_only");
    }
    // An NS below the apex is editable.
    expect((await add(owner, "example.com", { name: "sub", type: "NS", value: "ns1.other.net" })).statusCode).toBe(201);
    const closed = await add(owner, "closed.org", { name: "a", type: "A", value: "203.0.113.2" });
    expect(closed.statusCode).toBe(409);
    expect(closed.body).toContain("dns_zone_read_only");
    expect(digitalocean.zones.get("example.com")!.filter((r) => r.type === "NS")).toHaveLength(2);
    expect(writes(cloudflare)).toBe(0);
    expect(porkbun.seen.filter((s) => /\/dns\/(create|edit|delete)/.test(s.path))).toHaveLength(0);
  });

  it("says the provider's reason when it refuses, and 404 for a record that is gone", async () => {
    const { owner, digitalocean } = await setup();
    const www = (await list(owner, "example.com")).items.find((r) => r.name === "www")!;
    expect((await remove(owner, "example.com", "999999")).statusCode).toBe(404);
    digitalocean.zones.get("example.com")!.splice(0, digitalocean.zones.get("example.com")!.length);
    expect((await change(owner, "example.com", www.id, { value: "203.0.113.50" })).statusCode).toBe(404);
    await t.db.update((await import("../src/db/schema.ts")).dnsConnection).set({ credentials: (await import("../src/crypto.ts")).encrypt(JSON.stringify({ provider: "digitalocean", token: "revoked-token-0123456789" }), t.deps.key) });
    const res = await add(owner, "example.com", { name: "a", type: "A", value: "203.0.113.2" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("DigitalOcean did not accept the token");
  });
});

describe("ALIAS records", () => {
  const creates = (p: FakeProvider) => p.seen.filter((s) => /\/dns\/(create|edit)\//.test(s.path)).length;

  it("adds, changes and deletes an ALIAS at Porkbun, with its hostname sent and read without a trailing dot", async () => {
    const { owner, porkbun } = await setup();
    const res = await add(owner, "wines.com", { name: "@", type: "ALIAS", value: "Uixie.Porkbun.com." });
    expect(res.statusCode, res.body).toBe(201);
    const made = dnsRecordSchema.parse(res.json());
    expect(made).toMatchObject({ name: "@", type: "ALIAS", value: "uixie.porkbun.com", priority: null, editable: true });
    expect(porkbun.zones.get("wines.com")!.find((r) => r.id === made.id)).toMatchObject({ name: "wines.com", type: "ALIAS", content: "uixie.porkbun.com" });
    expect((await list(owner, "wines.com")).items.find((r) => r.type === "ALIAS")).toMatchObject({ editable: true, readOnlyReason: null });

    const changed = await change(owner, "wines.com", made.id, { value: "site.example.net" });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(dnsRecordSchema.parse(changed.json())).toMatchObject({ type: "ALIAS", value: "site.example.net" });
    expect(porkbun.zones.get("wines.com")!.find((r) => r.id === made.id)!.content).toBe("site.example.net");

    expect((await remove(owner, "wines.com", made.id)).json()).toEqual({ id: made.id, deleted: true });
    expect(porkbun.zones.get("wines.com")).toHaveLength(0);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("dns.record")).map((e) => (e.detail as { record: { type: string } }).record.type)).toEqual(["ALIAS", "ALIAS", "ALIAS"]);
  });

  it("refuses an A, AAAA, CNAME or second ALIAS beside an ALIAS, and an ALIAS beside them, before calling Porkbun; MX, TXT, NS and CAA may share its name", async () => {
    const { owner, porkbun } = await setup();
    expect((await add(owner, "wines.com", { name: "@", type: "ALIAS", value: "uixie.porkbun.com" })).statusCode).toBe(201);
    expect((await add(owner, "wines.com", { name: "shop", type: "ALIAS", value: "shops.example.net" })).statusCode).toBe(201);
    const www = dnsRecordSchema.parse((await add(owner, "wines.com", { name: "www", type: "A", value: "203.0.113.5" })).json());
    const before = creates(porkbun);
    const clash = async (res: { statusCode: number; body: string }, says: string) => { expect(res.statusCode, res.body).toBe(409); expect(res.body).toContain("dns_record_clash"); expect(res.body).toContain(says); };
    await clash(await add(owner, "wines.com", { name: "@", type: "A", value: "203.0.113.6" }), "wines.com is an ALIAS");
    await clash(await add(owner, "wines.com", { name: "@", type: "AAAA", value: "2001:db8::6" }), "wines.com is an ALIAS");
    await clash(await add(owner, "wines.com", { name: "@", type: "ALIAS", value: "other.example.net" }), "already has ALIAS records");
    await clash(await add(owner, "wines.com", { name: "shop", type: "CNAME", value: "other.example.net" }), "a CNAME cannot sit beside");
    await clash(await add(owner, "wines.com", { name: "www", type: "ALIAS", value: "other.example.net" }), "www.wines.com already has A records, and an ALIAS cannot sit beside");
    await clash(await change(owner, "wines.com", www.id, { name: "shop" }), "shop.wines.com is an ALIAS");
    expect(creates(porkbun)).toBe(before);
    for (const body of [{ type: "MX", value: "mail.wines.com" }, { type: "TXT", value: "v=spf1 -all" }, { type: "CAA", value: '0 issue "letsencrypt.org"' }]) {
      const res = await add(owner, "wines.com", { name: "@", ...body });
      expect(res.statusCode, res.body).toBe(201);
    }
    expect((await add(owner, "wines.com", { name: "shop", type: "NS", value: "ns1.other.net" })).statusCode).toBe(201);
  });

  it("refuses an ALIAS at DigitalOcean and Cloudflare, and a value that is not a hostname, saying what to use instead", async () => {
    const { owner, digitalocean, cloudflare, porkbun } = await setup();
    const cases: [string, Record<string, unknown>, string][] = [
      ["example.com", { name: "@", type: "ALIAS", value: "site.example.net" }, "DigitalOcean has no ALIAS records: add A and AAAA records, or a CNAME below the apex."],
      ["cf-site.io", { name: "@", type: "ALIAS", value: "site.example.net" }, "Cloudflare has no ALIAS type: add a CNAME, which Cloudflare flattens at the apex."],
      ["wines.com", { name: "@", type: "ALIAS", value: "203.0.113.5" }, "An ALIAS record holds a hostname, not an IP address."],
      ["wines.com", { name: "@", type: "ALIAS", value: "https://site.example.net/" }, "An ALIAS record holds a hostname such as target.example.com"],
    ];
    for (const [zone, body, why] of cases) {
      const res = await add(owner, zone, body);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.body).toContain(why);
    }
    expect([writes(digitalocean), writes(cloudflare), creates(porkbun)]).toEqual([0, 0, 0]);
  });
});
