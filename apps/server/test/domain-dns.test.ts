import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionSchema } from "@onenomad/schema/entities/dns";
import { domainAddedSchema, domainDnsCheckSchema, domainDnsRecordChangedSchema, domainListSchema, accountDomainListSchema, domainRemovedSchema } from "@onenomad/schema/entities/domain";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { eq } from "drizzle-orm";
import { auditEvent, dnsConnection, domain, domainDnsRecord, projectMember } from "../src/db/schema.ts";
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

async function setup(refuse?: Parameters<typeof fakeDigitalOcean>[2], porkbunZones: Parameters<typeof fakePorkbun>[1] = {}) {
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, { "example.com": [
    { type: "NS", name: "@", data: "ns1.digitalocean.com.", ttl: 1800 },
    { type: "A", name: "www", data: "203.0.113.1" },
    { type: "CNAME", name: "docs", data: "example.github.io." },
    { type: "A", name: "keep", data: IP },
  ] }, refuse));
  const porkbun = up(await fakePorkbun(PB, { "closed.org": { apiAccess: false, records: [] }, ...porkbunZones }));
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

  it("puts back the CNAME it had to delete first when the provider refuses the new record", async () => {
    const { owner, digitalocean, params } = await setup((b) => (b.type === "A" ? "That address is blocked." : null));
    const shape = () => doRecords(digitalocean).map((r) => `${r.name} ${r.type} ${r.data}`).sort(); // the CNAME comes back with a new id
    const before = shape();
    const res = await added(owner, params, { hostname: "docs.example.com", replaceDnsRecord: true });
    expect(res.dnsRecords).toMatchObject({ created: [], replaced: [], warning: expect.stringContaining("That address is blocked.") });
    expect(res.dnsRecords!.warning).toMatch(/CNAME example\.github\.io it was to replace was put back/);
    expect(shape()).toEqual(before);
    expect(await t.db.select().from(domainDnsRecord)).toHaveLength(0);
    expect((await t.db.select().from(auditEvent)).filter((e) => e.action.startsWith("dns.record_"))).toHaveLength(0);
  });

  it("a domain Porkbun parked: its parking ALIAS is replaced without asking, and the mail records stay", async () => {
    // As Porkbun parks a new domain: an ALIAS and a wildcard CNAME to its parking page, and mail forwarding.
    const parked = { apiAccess: true, records: [
      { name: "parked.com", type: "ALIAS", content: "uixie.porkbun.com" },
      { name: "*.parked.com", type: "CNAME", content: "uixie.porkbun.com" },
      { name: "parked.com", type: "MX", content: "fwd1.porkbun.com", prio: "10" },
      { name: "parked.com", type: "TXT", content: "v=spf1 include:_spf.porkbun.com ~all" },
    ] };
    const { owner, porkbun, params } = await setup(undefined, { "parked.com": parked });
    const shape = () => porkbun.zones.get("parked.com")!.map((r) => `${r.name} ${r.type} ${r.content}`).sort();
    const check = await t.call(routes.domainsDnsCheck, { as: owner, params, query: { hostname: "parked.com", pair: true } });
    expect(check.statusCode, check.body).toBe(200);
    const items = domainDnsCheckSchema.parse(check.json()).items;
    expect(items.map((i) => [i.hostname, i.state, i.found])).toEqual([
      ["parked.com", "missing", ["ALIAS uixie.porkbun.com"]], ["www.parked.com", "missing", []], // an explicit www beats the wildcard
    ]);
    expect(items[0]!.note).toBe("ALIAS uixie.porkbun.com is Porkbun's parking page: it is replaced without asking.");

    const dry = await add(owner, params, { hostname: "parked.com", pair: "www-to-apex" }, true);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.wouldDo.filter((w) => w.action.endsWith("DNS record")).map((w) => `${w.action} ${w.target}`)).toEqual([
      "delete DNS record parked.com", "create DNS record parked.com", "create DNS record www.parked.com",
    ]);
    expect(plan.warnings.join(" ")).toMatch(/ALIAS uixie\.porkbun\.com allows no record beside it, so it is deleted before A 203\.0\.113\.10 is made/);

    const res = await added(owner, params, { hostname: "parked.com", pair: "www-to-apex" });
    expect(res.dnsRecords).toMatchObject({ created: [{ name: "parked.com" }, { name: "www.parked.com" }], replaced: [{ name: "parked.com", was: ["ALIAS uixie.porkbun.com"] }], conflicts: [], warning: null });
    expect(shape()).toEqual([
      "*.parked.com CNAME uixie.porkbun.com", `parked.com A ${IP}`, "parked.com MX fwd1.porkbun.com", "parked.com TXT v=spf1 include:_spf.porkbun.com ~all", `www.parked.com A ${IP}`,
    ]);
    const removed = (await t.db.select().from(auditEvent)).filter((e) => e.action === "dns.record_remove");
    expect(removed.map((e) => (e.detail as { record: { type: string } }).record.type)).toEqual(["ALIAS"]);
  });

  it("asks before replacing an ALIAS that is not Porkbun's parking page", async () => {
    const own = { apiAccess: true, records: [{ name: "own.com", type: "ALIAS", content: "shop.example.net" }] };
    const { owner, porkbun, params } = await setup(undefined, { "own.com": own });
    const check = await t.call(routes.domainsDnsCheck, { as: owner, params, query: { hostname: "own.com" } });
    expect(domainDnsCheckSchema.parse(check.json()).items.map((i) => [i.state, i.found, i.note])).toEqual([["conflict", ["ALIAS shop.example.net"], null]]);
    const res = await added(owner, params, { hostname: "own.com" });
    expect(res.dnsRecords).toMatchObject({ created: [], conflicts: [{ name: "own.com", found: ["ALIAS shop.example.net"] }] });
    expect(porkbun.zones.get("own.com")!.map((r) => `${r.type} ${r.content}`)).toEqual(["ALIAS shop.example.net"]);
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

  it("gives an owner's token limited to some projects no records either: the account's DNS is not one project's", async () => {
    const { owner, digitalocean, s, params } = await setup();
    const limited = await t.tokenFor(owner, { scopes: ["domains"], projectIds: [s.project.id] });
    const res = await add(limited, params, { hostname: "www.example.com", dnsRecord: true, replaceDnsRecord: true });
    expect(res.statusCode).toBe(403);
    expect(res.json().detail).toMatchObject({ reason: "token_needs_all_projects" });
    expect((await added(limited, params, { hostname: "www.example.com", replaceDnsRecord: true })).dnsRecords).toBeNull();
    expect((await makeRecord(limited, params, "www.example.com")).statusCode).toBe(403);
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

const check = (as: Credentials, params: Params, hostname: string, pair = false) => t.call(routes.domainsDnsCheck, { as, params, query: { hostname, ...(pair && { pair: true }) } as never });
const makeRecord = (as: Credentials, params: Params, name: string, body: { replace?: boolean } = {}, dryRun = false) => t.call(routes.domainsDnsRecord, { as, params: { ...params, domain: name }, body: body as never, query: { dryRun } });
/** As if the zones were read from the providers a while ago, so a name in none of them makes Basecamp read them again. */
const ageZones = () => t.db.update(dnsConnection).set({ zonesCheckedAt: new Date(Date.now() - 5 * 60_000) });

describe("checking a name at the connected providers", () => {
  it("says what each name needs and what is there: missing, right, conflict, and the www half with pair", async () => {
    const { owner, params } = await setup();
    const states = async (name: string, pair = false) => {
      const res = await check(owner, params, name, pair);
      expect(res.statusCode, res.body).toBe(200);
      return domainDnsCheckSchema.parse(res.json()).items.map((i) => [i.hostname, i.state, i.found, i.zone]);
    };
    expect(await states("shop.example.com")).toEqual([["shop.example.com", "missing", [], "example.com"]]);
    expect(await states("keep.example.com")).toEqual([["keep.example.com", "right", [], "example.com"]]);
    expect(await states("docs.example.com")).toEqual([["docs.example.com", "conflict", ["CNAME example.github.io"], "example.com"]]);
    expect(await states("example.com", true)).toEqual([["example.com", "missing", [], "example.com"], ["www.example.com", "conflict", ["A 203.0.113.1"], "example.com"]]);
  });

  it("says why a name is not managed: no zone holds it, or the token may only read the zone", async () => {
    const { owner, params } = await setup();
    const items = async (name: string) => domainDnsCheckSchema.parse((await check(owner, params, name)).json()).items[0]!;
    expect(await items("shop.elsewhere.net")).toMatchObject({ state: "unmanaged", zone: null, note: expect.stringContaining("None of the connected DNS providers") });
    expect(await items("closed.org")).toMatchObject({ state: "unmanaged", zone: "closed.org", provider: "porkbun" });
  });

  it("finds a zone added at the provider after it was connected, and remembers it", async () => {
    const { owner, digitalocean, params } = await setup();
    digitalocean.zones.set("late.net", []);
    // Read moments ago: the stored list is trusted.
    expect(domainDnsCheckSchema.parse((await check(owner, params, "app.late.net")).json()).items[0]!.state).toBe("unmanaged");
    await ageZones();
    expect(domainDnsCheckSchema.parse((await check(owner, params, "app.late.net")).json()).items[0]).toMatchObject({ state: "missing", zone: "late.net", provider: "digitalocean" });
    const [conn] = await t.db.select().from(dnsConnection).where(eq(dnsConnection.name, "droplet"));
    expect(conn!.zones.map((z) => z.name)).toContain("late.net");
  });

  it("makes the record when a domain is added in a zone added at the provider since", async () => {
    const { owner, digitalocean, params } = await setup();
    digitalocean.zones.set("late.net", []);
    await ageZones();
    const res = await added(owner, params, { hostname: "app.late.net" });
    expect(res.dnsRecords).toMatchObject({ zone: "late.net", created: [{ name: "app.late.net", type: "A", value: IP }] });
    expect(digitalocean.zones.get("late.net")!.find((r) => r.name === "app")).toMatchObject({ type: "A", data: IP });
  });

  it("is the owner's only: a project admin is refused and nothing is read", async () => {
    const { owner, digitalocean, s, params } = await setup();
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: admin.userId, role: "admin" });
    const before = digitalocean.seen.length;
    expect((await check(admin, params, "shop.example.com")).statusCode).toBe(403);
    expect((await makeRecord(admin, params, "shop.example.com")).statusCode).toBe(403);
    expect(digitalocean.seen.length).toBe(before);
  });
});

describe("making an added domain's record", () => {
  it("makes it for a domain added without one, remembers it and checks the domain", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "shop.example.com", dnsRecord: false });
    expect(doRecords(digitalocean).some((r) => r.name === "shop")).toBe(false);
    const dry = await makeRecord(owner, params, "shop.example.com", {}, true);
    expect(dryRunPlanSchema.parse(dry.json()).wouldDo).toEqual([expect.objectContaining({ action: "create DNS record", target: "shop.example.com" })]);
    expect(doRecords(digitalocean).some((r) => r.name === "shop")).toBe(false);
    const res = await makeRecord(owner, params, "shop.example.com");
    expect(res.statusCode, res.body).toBe(200);
    const body = domainDnsRecordChangedSchema.parse(res.json());
    expect(body.dnsRecords.created).toEqual([{ name: "shop.example.com", type: "A", value: IP }]);
    expect(body.domain.dns).toMatchObject({ zone: "example.com", records: 1 });
    expect(body.domain.check).toMatchObject({ passed: false });
    expect(doRecords(digitalocean).find((r) => r.name === "shop")).toMatchObject({ type: "A", data: IP });
    const [asked] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "domain.dns_record"));
    expect(asked).toMatchObject({ targetId: body.domain.id, detail: { hostname: "shop.example.com", replace: false, created: 1, replaced: 0 } });
  });

  it("leaves what the name has unless asked to replace it, then replaces it", async () => {
    const { owner, digitalocean, params } = await setup();
    await added(owner, params, { hostname: "docs.example.com" });
    const writesBefore = writes(digitalocean);
    const left = domainDnsRecordChangedSchema.parse((await makeRecord(owner, params, "docs.example.com")).json());
    expect(left.dnsRecords).toMatchObject({ created: [], conflicts: [{ name: "docs.example.com", found: ["CNAME example.github.io"] }] });
    expect(writes(digitalocean)).toBe(writesBefore);
    const replaced = domainDnsRecordChangedSchema.parse((await makeRecord(owner, params, "docs.example.com", { replace: true })).json());
    expect(replaced.dnsRecords).toMatchObject({ created: [{ name: "docs.example.com" }], replaced: [{ name: "docs.example.com", was: ["CNAME example.github.io"] }], conflicts: [] });
    expect(doRecords(digitalocean).filter((r) => r.name === "docs").map((r) => `${r.type} ${r.data}`)).toEqual([`A ${IP}`]);
  });

  it("refuses a domain no connected zone can change, with the record to create by hand", async () => {
    const { owner, params } = await setup();
    await added(owner, params, { hostname: "shop.elsewhere.net" });
    const res = await makeRecord(owner, params, "shop.elsewhere.net");
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "conflict", detail: { reason: "domain_dns_unmanaged" }, hint: expect.stringContaining(`A shop.elsewhere.net ${IP}`) });
  });
});
