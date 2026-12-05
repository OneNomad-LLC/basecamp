import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionSchema } from "@onenomad/schema/entities/dns";
import { domainAddedSchema, domainListSchema, accountDomainListSchema, domainRemovedSchema } from "@onenomad/schema/entities/domain";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { eq } from "drizzle-orm";
import { auditEvent, domain, domainDnsRecord, projectMember } from "../src/db/schema.ts";
import type { DnsRecord } from "../src/dns/adapter.ts";
import type { Resolver } from "../src/domains/dns.ts";
import { managedZone, nameIn, planRecords } from "../src/domains/managed-dns.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { fakeDigitalOcean, fakePorkbun, type FakeProvider } from "./dns-fakes.ts";

// Domains that get their own DNS records (task 12.3), through the API against the fake providers: the record made for a name, an apex and www, a wildcard; what already
// exists (kept, reported, replaced on request); what Basecamp remembers and removes with the domain, and never more; a provider that fails; the dry runs.

const t = withTestApp();
beforeEach(() => t.reset());

const IP = "203.0.113.10"; // the seeded server's address
const DO_TOKEN = "dop_v1_digitalocean_secret_token";
const PB = { apiKey: "pk1_porkbun_api_key_value", secretKey: "sk1_porkbun_secret_key_value" };
const closers: FakeProvider[] = [];
afterEach(async () => { delete t.deps.config.dnsApiUrls; delete t.deps.resolver; await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

// DNS has not caught up when the check runs right after the records are made, so the domain stays pending and only its last check is set.
const nothingYet: Resolver = { resolve4: async () => { throw Object.assign(new Error("no"), { code: "ENOTFOUND" }); }, resolveCname: async () => { throw Object.assign(new Error("no"), { code: "ENODATA" }); } };

async function setup(refuse?: Parameters<typeof fakeDigitalOcean>[2]) {
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, { "example.com": [
    { type: "NS", name: "@", data: "ns1.digitalocean.com.", ttl: 1800 },
    { type: "A", name: "www", data: "203.0.113.1" },
    { type: "CNAME", name: "docs", data: "example.github.io." },
    { type: "A", name: "keep", data: IP },
  ] }, refuse));
  const porkbun = up(await fakePorkbun(PB, { "closed.org": { apiAccess: false, records: [] } }));
  t.deps.config.dnsApiUrls = { digitalocean: digitalocean.url, porkbun: porkbun.url };
  t.deps.resolver = nothingYet;
  const owner = await t.signedInOwner();
  for (const [name, credentials] of [["droplet", { provider: "digitalocean", token: DO_TOKEN }], ["porkbun", { provider: "porkbun", ...PB }]] as const) {
    const res = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name, credentials } as never });
    expect(res.statusCode, res.body).toBe(201);
    dnsConnectionSchema.parse(res.json());
  }
  const s = await seedDeployable(t.db, owner.organisationId);
  return { owner, digitalocean, porkbun, s, params: { project: s.project.slug, app: s.app.slug } };
}

type Params = { project: string; app: string };
const add = (as: Credentials, params: Params, body: Record<string, unknown>, dryRun = false) => t.call(routes.domainsAdd, { as, params, body: body as never, query: { dryRun } });
const remove = (as: Credentials, params: Params, name: string, query: { dryRun?: boolean; dnsRecords?: boolean } = {}) => t.call(routes.domainsRemove, { as, params: { ...params, domain: name }, query });
const added = async (as: Credentials, params: Params, body: Record<string, unknown>) => {
  const res = await add(as, params, body);
  expect(res.statusCode, res.body).toBe(201);
  return domainAddedSchema.parse(res.json());
};
const writes = (p: FakeProvider) => p.seen.filter((s) => s.method !== "GET").length;
const doRecords = (p: { zones: Map<string, { name: string; type: string; data: string; id: number }[]> }) => p.zones.get("example.com")!;

describe("which records a domain needs", () => {
  const conns = [{ id: "dns_a", zones: [{ name: "example.com", writable: true, note: null }, { name: "eu.example.com", writable: true, note: null }, { name: "locked.org", writable: false, note: "x" }] }] as never;
  it("finds the longest writable zone and names the record in it", () => {
    expect(managedZone(conns, "shop.example.com")!.zone).toBe("example.com");
    expect(managedZone(conns, "shop.eu.example.com")!.zone).toBe("eu.example.com");
    expect(managedZone(conns, "*.example.com")!.zone).toBe("example.com");
    expect(managedZone(conns, "notexample.com")).toBeNull();
    expect(managedZone(conns, "locked.org")).toBeNull();
    expect([nameIn("example.com", "example.com"), nameIn("www.example.com", "example.com"), nameIn("*.example.com", "example.com"), nameIn("*.shop.example.com", "example.com")]).toEqual(["@", "www", "*", "*.shop"]);
  });

  it("keeps a right record, and sets every other A, AAAA or CNAME at the name against it", () => {
    const rec = (id: string, name: string, type: string, value: string): DnsRecord => ({ id, name, type, value, ttl: null, priority: null, proxied: null });
    const want = (name: string) => ({ host: name, name, type: "A" as const, value: IP });
    const items = planRecords([want("a"), want("b"), want("c"), want("d")], [rec("1", "a", "A", IP), rec("2", "b", "A", "198.51.100.1"), rec("3", "c", "CNAME", "x.example.net"), rec("4", "a", "AAAA", "2001:db8::1"), rec("5", "d", "TXT", "hello")]);
    expect(items.map((i) => [i.want.name, i.exact, i.found.map((f) => f.id)])).toEqual([["a", true, ["4"]], ["b", false, ["2"]], ["c", false, ["3"]], ["d", false, []]]);
  });
});

describe("adding a domain in a managed zone", () => {
  it("makes the A record, remembers it, audits it, checks the domain at once and says the DNS is managed here", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await added(owner, params, { hostname: "shop.example.com" });
    expect(res.dnsRecords).toMatchObject({ zone: "example.com", provider: "digitalocean", created: [{ name: "shop.example.com", type: "A", value: IP }], kept: [], replaced: [], conflicts: [], warning: null });
    expect(doRecords(digitalocean).find((r) => r.name === "shop")).toMatchObject({ type: "A", data: IP });
    expect(res.dns).toEqual({ zone: "example.com", provider: "digitalocean", connection: "droplet", records: 1 });
    expect(res.status).toBe("pending");
    expect(res.check).toMatchObject({ passed: false }); // the check ran right away; DNS had not caught up
    expect(await t.db.select().from(domainDnsRecord)).toHaveLength(1);
    const audit = (await t.db.select().from(auditEvent)).filter((e) => e.action === "dns.record_add");
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]!.detail)).not.toContain(DO_TOKEN);
    expect(audit[0]!.detail).toMatchObject({ zone: "example.com", domain: "shop.example.com", record: { name: "shop", type: "A", value: IP } });

    const list = domainListSchema.parse((await t.call(routes.domainsList, { as: owner, params })).json());
    expect(list.items[0]!.dns).toMatchObject({ zone: "example.com", records: 1 });
    const all = accountDomainListSchema.parse((await t.call(routes.domainsListAll, { as: owner })).json());
    expect(all.items[0]!.dns).toMatchObject({ zone: "example.com", connection: "droplet" });
  });

  it("leaves a name outside every managed zone alone, and does nothing when dnsRecord is false", async () => {
    const { owner, digitalocean, params } = await setup();
    const outside = await added(owner, params, { hostname: "shop.elsewhere.dev" });
    expect(outside).toMatchObject({ dnsRecords: null, dns: null });
    const off = await added(owner, params, { hostname: "off.example.com", dnsRecord: false });
    expect(off).toMatchObject({ dnsRecords: null, dns: { zone: "example.com", records: 0 } });
    expect(writes(digitalocean)).toBe(0);
  });

  it("treats a zone the provider shows read-only as not managed", async () => {
    const { owner, params } = await setup();
    expect((await added(owner, params, { hostname: "shop.closed.org" })).dns).toBeNull();
  });

  it("makes both names of an apex and www pair, with the apex at @", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await added(owner, params, { hostname: "example.com", pair: "apex-to-www", replaceDnsRecord: true });
    expect(res.dnsRecords!.created.map((r) => r.name).sort()).toEqual(["example.com", "www.example.com"]);
    expect(doRecords(digitalocean).filter((r) => r.type === "A" && ["@", "www"].includes(r.name)).map((r) => `${r.name} ${r.data}`).sort()).toEqual([`@ ${IP}`, `www ${IP}`]);
    expect(res.dnsRecords!.replaced).toEqual([{ name: "www.example.com", type: "A", value: IP, was: ["A 203.0.113.1"] }]);
    expect([res.dns!.records, res.companion!.dns!.records]).toEqual([1, 1]);
  });

  it("makes a wildcard record named *", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await added(owner, params, { hostname: "*.example.com" });
    expect(res.dnsRecords!.created).toEqual([{ name: "*.example.com", type: "A", value: IP }]);
    expect(doRecords(digitalocean).find((r) => r.name === "*")).toMatchObject({ type: "A", data: IP });
  });

  it("reports a record with another value, and a CNAME, and changes neither until asked", async () => {
    const { owner, digitalocean, params } = await setup();
    const before = JSON.stringify(doRecords(digitalocean));
    const res = await added(owner, params, { hostname: "www.example.com" });
    expect(res.dnsRecords).toMatchObject({ created: [], conflicts: [{ name: "www.example.com", type: "A", value: IP, found: ["A 203.0.113.1"] }] });
    const cname = await added(owner, params, { hostname: "docs.example.com" });
    expect(cname.dnsRecords!.conflicts[0]).toMatchObject({ found: ["CNAME example.github.io"] });
    expect(JSON.stringify(doRecords(digitalocean))).toBe(before);
    expect(await t.db.select().from(domainDnsRecord)).toHaveLength(0);
    expect(res.dns!.records).toBe(0);
  });

  it("replaces them when the caller says so, deleting the old record and auditing both changes", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await added(owner, params, { hostname: "docs.example.com", replaceDnsRecord: true });
    expect(res.dnsRecords).toMatchObject({ created: [{ name: "docs.example.com" }], replaced: [{ name: "docs.example.com", was: ["CNAME example.github.io"] }], conflicts: [] });
    expect(doRecords(digitalocean).filter((r) => r.name === "docs").map((r) => `${r.type} ${r.data}`)).toEqual([`A ${IP}`]);
    const actions = (await t.db.select().from(auditEvent)).map((e) => e.action).filter((a) => a.startsWith("dns.record_"));
    expect(actions.sort()).toEqual(["dns.record_add", "dns.record_remove"]);
  });

  it("leaves the old records where they were when the provider refuses the new one", async () => {
    const { owner, digitalocean, params } = await setup((b) => (b.type === "A" ? "That address is blocked." : null));
    const before = JSON.stringify(doRecords(digitalocean));
    const res = await added(owner, params, { hostname: "docs.example.com", replaceDnsRecord: true });
    expect(res.dnsRecords).toMatchObject({ created: [], replaced: [], warning: expect.stringContaining("That address is blocked.") });
    expect(JSON.stringify(doRecords(digitalocean))).toBe(before);
    expect(await t.db.select().from(domainDnsRecord)).toHaveLength(0);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("dns.record_"))).toHaveLength(0);
  });

  it("keeps a record that is already right, and removing the domain does not remove it", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await added(owner, params, { hostname: "keep.example.com" });
    expect(res.dnsRecords).toMatchObject({ created: [], kept: [{ name: "keep.example.com" }] });
    expect(writes(digitalocean)).toBe(0);
    const gone = domainRemovedSchema.parse((await remove(owner, params, "keep.example.com")).json());
    expect(gone.dns).toBeNull();
    expect(doRecords(digitalocean).some((r) => r.name === "keep")).toBe(true);
  });

  it("adds the domain all the same, with a warning, when the provider cannot be reached", async () => {
    const { owner, digitalocean, params } = await setup();
    await digitalocean.close();
    const res = await added(owner, params, { hostname: "shop.example.com" });
    expect(res.dnsRecords!.warning).toContain("The domain is added");
    expect(res.dnsRecords!.created).toEqual([]);
    expect(await t.db.select().from(domain).where(eq(domain.hostname, "shop.example.com"))).toHaveLength(1);
    expect(res.dns).toMatchObject({ records: 0 });
  });

  it("asks for the owner when someone else asks for records outright, and gives them none by default", async () => {
    const { owner, digitalocean, params } = await setup();
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect([403, 404]).toContain((await add(admin, params, { hostname: "shop.example.com", dnsRecord: true })).statusCode);
    expect(writes(digitalocean)).toBe(0);
  });
});

describe("dry runs", () => {
  it("shows the records an add would create, replace or leave, and changes nothing", async () => {
    const { owner, digitalocean, params } = await setup();
    const res = await add(owner, params, { hostname: "example.com", pair: "apex-to-www" }, true);
    expect(res.statusCode, res.body).toBe(200);
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.filter((w) => w.action === "create DNS record").map((w) => w.target)).toEqual(["example.com"]);
    expect(plan.warnings.join(" ")).toContain("www.example.com already has A 203.0.113.1");
    const replace = dryRunPlanSchema.parse((await add(owner, params, { hostname: "docs.example.com", replaceDnsRecord: true }, true)).json());
    expect(replace.wouldDo.map((w) => w.action)).toEqual(["add domain", "delete DNS record", "create DNS record"]);
    expect(writes(digitalocean)).toBe(0);
    expect(await t.db.select().from(domain)).toHaveLength(0);
  });
});

describe("removing a domain", () => {
  it("removes the records Basecamp made and no others, and audits each", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com" });
    const dry = dryRunPlanSchema.parse((await remove(owner, params, "shop.example.com", { dryRun: true })).json());
    expect(dry.wouldDo.map((w) => w.action)).toEqual(["remove domain", "delete DNS record"]);
    expect(doRecords(digitalocean).some((r) => r.name === "shop")).toBe(true);

    const res = domainRemovedSchema.parse((await remove(owner, params, "shop.example.com")).json());
    expect(res.dns).toEqual({ removed: [{ name: "shop.example.com", type: "A", value: IP }], left: [] });
    expect(doRecords(digitalocean).map((r) => r.name).sort()).toEqual(["@", "docs", "keep", "www"]);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action === "dns.record_remove")).toHaveLength(1);
    expect(await t.db.select().from(domainDnsRecord)).toHaveLength(0);
  });

  it("leaves a record that was changed at the provider since, with a note", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com" });
    doRecords(digitalocean).find((r) => r.name === "shop")!.data = "198.51.100.77";
    const res = domainRemovedSchema.parse((await remove(owner, params, "shop.example.com")).json());
    expect(res.dns!.removed).toEqual([]);
    expect(res.dns!.left).toEqual([{ name: "shop.example.com", type: "A", value: IP, why: expect.stringContaining("now A 198.51.100.77") }]);
    expect(doRecords(digitalocean).find((r) => r.name === "shop")!.data).toBe("198.51.100.77");
  });

  it("keeps the records when dnsRecords is false", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com" });
    const res = domainRemovedSchema.parse((await remove(owner, params, "shop.example.com", { dnsRecords: false })).json());
    expect(res.dns).toEqual({ removed: [], left: [{ name: "shop.example.com", type: "A", value: IP, why: expect.stringContaining("asked to keep") }] });
    expect(doRecords(digitalocean).some((r) => r.name === "shop")).toBe(true);
  });

  it("removes the domain for a non-owner, leaves the records and lists them with why, in the plan and in the answer", async () => {
    const { owner, digitalocean, s, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com" });
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: admin.userId, role: "admin" });
    const why = "only the account owner changes DNS records; remove them by hand or ask the owner";
    const dry = dryRunPlanSchema.parse((await remove(admin, params, "shop.example.com", { dryRun: true })).json());
    expect(dry.warnings.join(" ")).toContain(`A shop.example.com -> ${IP} stays at the provider: ${why}`);
    const res = await remove(admin, params, "shop.example.com");
    expect(res.statusCode, res.body).toBe(200);
    expect(domainRemovedSchema.parse(res.json()).dns).toEqual({ removed: [], left: [{ name: "shop.example.com", type: "A", value: IP, why }] });
    expect(await t.db.select().from(domain)).toHaveLength(0);
    expect(doRecords(digitalocean).some((r) => r.name === "shop")).toBe(true);
  });

  it("removes the domain and leaves the records, saying why, when the provider fails", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com" });
    await digitalocean.close();
    const res = await remove(owner, params, "shop.example.com");
    expect(res.statusCode, res.body).toBe(200);
    const body = domainRemovedSchema.parse(res.json());
    expect(body.dns!.left).toHaveLength(1);
    expect(await t.db.select().from(domain)).toHaveLength(0);
  });
});
