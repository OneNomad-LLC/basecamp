import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dnsConnectionListSchema, dnsNameserversChangeSchema, dnsNameserversSchema, dnsRecordWrittenSchema, dnsZoneCopyResultSchema, dnsZoneSchema } from "@onenomad/schema/entities/dns";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent } from "../src/db/schema.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { fakeCloudflare, fakeDigitalOcean, fakePorkbun, porkbunAccounts, type FakeProvider } from "./dns-fakes.ts";

// Moving a domain's DNS through the API against the fake providers, as a typical account is: domains registered at Porkbun (most served there, some by
// Cloudflare), and a DigitalOcean connection with no zones. A zone is made at DigitalOcean, copied there (an ALIAS turned into addresses), and the domain's
// nameservers are read and switched at Porkbun, with every refusal that keeps a domain from going dark.

const t = withTestApp();
beforeEach(() => t.reset());

const DO_TOKEN = "dop_v1_digitalocean_secret_token";
const CF_TOKEN = "cf_secret_api_token_0123456789";
const PB = { apiKey: "pk1_porkbun_api_key_value", secretKey: "sk1_porkbun_secret_key_value" };
const PB_NS = ["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com", "maceio.ns.porkbun.com", "salvador.ns.porkbun.com"];
const CF_NS = ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];
const DO_NS = ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"];
const closers: FakeProvider[] = [];
afterEach(async () => { delete t.deps.config.dnsApiUrls; delete t.deps.resolver; await Promise.all(closers.splice(0).map((p) => p.close())); });
const up = <T extends FakeProvider>(p: T): T => { closers.push(p); return p; };

async function setup() {
  const porkbun = up(await fakePorkbun(PB, {
    "wines.com": { apiAccess: true, records: [
      { name: "wines.com", type: "ALIAS", content: "pixie.porkbun.com" },
      { name: "www.wines.com", type: "CNAME", content: "wines.com" },
      { name: "wines.com", type: "MX", content: "mail.wines.com", prio: "10" },
      { name: "wines.com", type: "TXT", content: "v=spf1 -all" },
      { name: "wines.com", type: "NS", content: "curitiba.ns.porkbun.com" },
      { name: "_25._tcp.mail.wines.com", type: "TLSA", content: "3 1 1 abcd" },
    ] },
    "served.dev": { apiAccess: true, records: [], ns: CF_NS },
    "signed.net": { apiAccess: true, records: [], dnssec: { "2371": { keyTag: "2371", alg: "13", digestType: "2", digest: "1F98" } } },
    "parked.org": { apiAccess: true, records: [{ name: "parked.org", type: "A", content: "198.51.100.20" }], ns: ["ns1.example-host.net", "ns2.example-host.net"] },
  }));
  const cloudflare = up(await fakeCloudflare(CF_TOKEN, {
    "served.dev": [{ type: "A", name: "served.dev", content: "203.0.113.5", proxied: true }, { type: "CNAME", name: "www.served.dev", content: "served.dev", ttl: 300 }],
    "cf-only.io": [],
  }));
  const digitalocean = up(await fakeDigitalOcean(DO_TOKEN, {}));
  t.deps.config.dnsApiUrls = { digitalocean: digitalocean.url, porkbun: porkbun.url, cloudflare: cloudflare.url };
  const ns: Record<string, string[]> = { "wines.com": PB_NS, "served.dev": CF_NS, "signed.net": PB_NS, "parked.org": ["ns1.example-host.net", "ns2.example-host.net"], "cf-only.io": CF_NS };
  t.deps.resolver = {
    resolve4: async (n) => (n === "pixie.porkbun.com" ? ["44.227.65.245"] : []), resolve6: async (n) => (n === "pixie.porkbun.com" ? ["2600:1f14::1"] : []),
    resolveCname: async () => [], resolveNs: async (n) => ns[n] ?? [],
  };
  const owner = await t.signedInOwner();
  for (const [name, credentials] of [["porkbun", { provider: "porkbun", ...PB }], ["cf", { provider: "cloudflare", token: CF_TOKEN }], ["droplet", { provider: "digitalocean", token: DO_TOKEN }]] as const) {
    const res = await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name, credentials } as never });
    expect(res.statusCode, res.body).toBe(201);
  }
  const member = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  return { owner, member, porkbun, cloudflare, digitalocean };
}

const create = (as: Credentials, connection: string, name: string, dryRun = false) => t.call(routes.dnsZonesCreate, { as, params: { connection }, body: { name }, query: { dryRun } });
const copy = (as: Credentials, zone: string, body: { to: string; from?: string }, dryRun = false) => t.call(routes.dnsZoneCopy, { as, params: { zone }, body, query: { dryRun } });
const getNs = (as: Credentials, zone: string) => t.call(routes.dnsNameserversGet, { as, params: { zone } });
const setNs = (as: Credentials, zone: string, body: { to?: string; nameservers?: string[]; force?: boolean }, dryRun = false) => t.call(routes.dnsNameserversSet, { as, params: { zone }, body, query: { dryRun } });
const writes = (p: FakeProvider) => p.seen.filter((s) => s.method !== "GET" && !/\/(retrieve|listAll|getNs|getDnssecRecords)\b/.test(s.path)).length;
const actions = async () => (await t.db.select().from(auditEvent)).map((e) => e.action);
const zonesOf = async (as: Credentials, connection: string) => dnsConnectionListSchema.parse((await t.call(routes.dnsConnectionsList, { as })).json()).items.find((c) => c.name === connection)!.zones;
const conflictReason = (res: { json(): unknown }) => (res.json() as { detail?: { reason?: string } }).detail?.reason;

describe("create a zone", () => {
  it("makes an empty zone at DigitalOcean, marked as served elsewhere until the nameservers move, and audits it; a dry run makes nothing", async () => {
    const { owner, digitalocean } = await setup();
    const dry = await create(owner, "droplet", "Wines.com", true);
    expect(dry.statusCode, dry.body).toBe(200);
    expect(dryRunPlanSchema.parse(dry.json()).summary).toBe("Would make the zone wines.com at DigitalOcean (droplet). It answers nothing until the domain's nameservers point to DigitalOcean.");
    expect(digitalocean.zones.size).toBe(0);

    const res = await create(owner, "droplet", "wines.com");
    expect(res.statusCode, res.body).toBe(201);
    expect(dnsZoneSchema.parse(res.json())).toMatchObject({ name: "wines.com", provider: "digitalocean", connection: { name: "droplet" }, writable: true, servedElsewhere: PB_NS.join(", ") });
    expect(digitalocean.seen.find((s) => s.method === "POST")).toMatchObject({ path: "/v2/domains", body: { name: "wines.com" } });
    expect((await zonesOf(owner, "droplet")).map((z) => z.name)).toEqual(["wines.com"]);
    const event = (await t.db.select().from(auditEvent)).find((e) => e.action === "dns.zone_create")!;
    expect(event.detail).toEqual({ zone: "wines.com", connection: "droplet", provider: "digitalocean" });
    expect(JSON.stringify(event)).not.toContain(DO_TOKEN);
  });

  it("refuses Porkbun, Cloudflare, a zone the connection has, a bad name, an unknown connection, and anyone but the owner, making nothing", async () => {
    const { owner, member, digitalocean, porkbun, cloudflare } = await setup();
    await create(owner, "droplet", "wines.com");
    const before = [writes(digitalocean), writes(porkbun), writes(cloudflare)];
    for (const dryRun of [true, false]) {
      const pb = await create(owner, "porkbun", "new.dev", dryRun);
      expect([pb.statusCode, conflictReason(pb)]).toEqual([409, "dns_zone_create_unsupported"]);
      expect(pb.body).toContain("Porkbun has a zone only for a domain registered there");
      const cf = await create(owner, "cf", "new.dev", dryRun);
      expect([cf.statusCode, conflictReason(cf)]).toEqual([409, "dns_zone_create_unsupported"]);
      expect(cf.body).toContain("does not make Cloudflare zones yet");
      expect(conflictReason(await create(owner, "droplet", "wines.com", dryRun))).toBe("dns_zone_exists");
    }
    expect((await create(owner, "droplet", "not a zone")).statusCode).toBe(400);
    expect((await create(owner, "nope", "new.dev")).statusCode).toBe(404);
    expect((await create(member, "droplet", "new.dev")).statusCode).toBe(403);
    expect([writes(digitalocean), writes(porkbun), writes(cloudflare)]).toEqual(before);
    expect((await actions()).filter((a) => a === "dns.zone_create")).toHaveLength(1);
  });
});

describe("copy a zone", () => {
  it("copies a Porkbun zone to DigitalOcean, making the zone first: the ALIAS becomes the addresses it answers with, the apex NS and an unknown type are skipped", async () => {
    const { owner, digitalocean } = await setup();
    const dry = await copy(owner, "wines.com", { to: "droplet" }, true);
    expect(dry.statusCode, dry.body).toBe(200);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.summary).toBe("Would make wines.com at DigitalOcean (droplet), then copy from Porkbun (porkbun) into it: add 5, change 0 and leave 0 alone; 2 skipped, 1 converted.");
    expect(plan.wouldDo[0]).toMatchObject({ action: "create DNS zone", target: "wines.com" });
    expect(plan.warnings).toEqual([
      "ALIAS @ -> pixie.porkbun.com becomes A 44.227.65.245, AAAA 2600:1f14::1. Resolved to the target's addresses when copied: these do not follow later changes to them.",
      "NS @ curitiba.ns.porkbun.com skipped: The apex NS records name the zone's nameservers, which are set at the registrar.",
      "TLSA _25._tcp.mail 3 1 1 abcd skipped: TLSA records are not copied.",
    ]);
    expect(digitalocean.seen.filter((s) => s.method !== "GET")).toHaveLength(0);

    const res = await copy(owner, "wines.com", { to: "droplet" });
    expect(res.statusCode, res.body).toBe(200);
    const out = dnsZoneCopyResultSchema.parse(res.json());
    expect(out).toMatchObject({ zone: "wines.com", from: { connection: { name: "porkbun" }, provider: "porkbun" }, to: { connection: { name: "droplet" }, provider: "digitalocean" }, created: true, added: 5, changed: 0, left: 0, failed: 0 });
    expect(out.converted).toEqual([{ name: "@", type: "ALIAS", value: "pixie.porkbun.com", records: ["A 44.227.65.245", "AAAA 2600:1f14::1"], note: expect.stringContaining("do not follow later changes") }]);
    expect(out.skipped.map((s) => s.text)).toEqual(["NS @ curitiba.ns.porkbun.com", "TLSA _25._tcp.mail 3 1 1 abcd"]);
    expect(out.results.find((r) => r.type === "AAAA")!.note).toContain("From ALIAS @ -> pixie.porkbun.com.");
    expect(out.notSeen).toMatchObject({ answeredBy: PB_NS.join(", "), connection: { name: "droplet" }, provider: "digitalocean", canSwitch: true });
    expect(digitalocean.zones.get("wines.com")!.map((r) => `${r.type} ${r.name} ${r.data}`).sort()).toEqual([
      "A @ 44.227.65.245", "AAAA @ 2600:1f14::1", "CNAME www wines.com.", "MX @ mail.wines.com.", "NS @ ns1.digitalocean.com.", "NS @ ns2.digitalocean.com.", "NS @ ns3.digitalocean.com.", "SOA @ 1800", "TXT @ v=spf1 -all",
    ]);
    const all = await actions();
    expect(all.filter((a) => a === "dns.zone_create")).toHaveLength(1);
    expect(all.filter((a) => a === "dns.record_add")).toHaveLength(5);
    expect((await t.db.select().from(auditEvent)).find((e) => e.action === "dns.zone_copy")!.detail).toMatchObject({ zone: "wines.com", connection: "droplet", copiedFrom: "porkbun", created: true, added: 5, skipped: 2, converted: 1 });

    // Again: the zone is there and every record with it; nothing is sent.
    const sent = writes(digitalocean);
    expect(dnsZoneCopyResultSchema.parse((await copy(owner, "wines.com", { to: "droplet" })).json())).toMatchObject({ created: false, added: 0, left: 5 });
    expect(writes(digitalocean)).toBe(sent);
  });

  it("copies from the connection whose provider answers, and says a record Cloudflare proxied answers with its address at the target", async () => {
    const { owner, digitalocean } = await setup();
    const out = dnsZoneCopyResultSchema.parse((await copy(owner, "served.dev", { to: "droplet" })).json());
    expect(out.from.connection.name).toBe("cf");
    expect(out).toMatchObject({ created: true, added: 2, converted: [] });
    expect(out.results.find((r) => r.type === "A")!.note).toContain("Proxied by Cloudflare at the source");
    expect(digitalocean.zones.get("served.dev")!.map((r) => `${r.type} ${r.name} ${r.data}`)).toEqual(expect.arrayContaining(["A @ 203.0.113.5", "CNAME www served.dev."]));
  });

  it("refuses to copy a zone only a provider that does not answer has, unless that source is named", async () => {
    const { owner, digitalocean } = await setup();
    for (const dryRun of [true, false]) {
      const res = await copy(owner, "parked.org", { to: "droplet" }, dryRun);
      expect([res.statusCode, conflictReason(res)]).toEqual([409, "dns_zone_not_live"]);
      expect(res.body).toContain("ns1.example-host.net, ns2.example-host.net answer for parked.org, not Porkbun (porkbun), so the records at porkbun are not the live ones.");
      expect(res.body).toContain("--from porkbun");
    }
    expect(digitalocean.seen.filter((s) => s.method !== "GET")).toHaveLength(0);
    const out = dnsZoneCopyResultSchema.parse((await copy(owner, "parked.org", { to: "droplet", from: "porkbun" })).json());
    expect(out).toMatchObject({ from: { connection: { name: "porkbun" } }, created: true, added: 1 });
    expect(digitalocean.zones.get("parked.org")!.map((r) => `${r.type} ${r.name} ${r.data}`)).toContain("A @ 198.51.100.20");
  });

  it("copies an ALIAS as an ALIAS into a Porkbun zone, here from a second Porkbun account", async () => {
    const { owner, porkbun } = await setup();
    const PB2 = { apiKey: "pk1_second_account_key", secretKey: "sk1_second_account_secret" };
    const second = up(await fakePorkbun(PB2, { "served.dev": { apiAccess: true, ns: CF_NS, records: [
      { name: "served.dev", type: "ALIAS", content: "pixie.porkbun.com" }, { name: "served.dev", type: "MX", content: "mail.served.dev", prio: "10" },
    ] } }));
    t.deps.config.dnsApiUrls!.porkbun = up(await porkbunAccounts([{ apiKey: PB.apiKey, fake: porkbun }, { apiKey: PB2.apiKey, fake: second }])).url;
    expect((await t.call(routes.dnsConnectionsCreate, { as: owner, body: { name: "porkbun2", credentials: { provider: "porkbun", ...PB2 } } as never })).statusCode).toBe(201);

    const plan = dryRunPlanSchema.parse((await copy(owner, "served.dev", { to: "porkbun", from: "porkbun2" }, true)).json());
    expect(plan.summary).toBe("Would copy from Porkbun (porkbun2) into Porkbun (porkbun): add 2, change 0 and leave 0 alone; 0 skipped, 0 converted.");
    expect(plan.warnings).toEqual([]);
    const out = dnsZoneCopyResultSchema.parse((await copy(owner, "served.dev", { to: "porkbun", from: "porkbun2" })).json());
    expect(out).toMatchObject({ added: 2, failed: 0, converted: [], skipped: [] });
    expect(porkbun.zones.get("served.dev")!.map((r) => `${r.type} ${r.name} ${r.content}`).sort()).toEqual(["ALIAS served.dev pixie.porkbun.com", "MX served.dev mail.served.dev"]);
  });

  it("refuses a target whose provider cannot make the zone, the same connection, an unknown one, and anyone but the owner, sending nothing", async () => {
    const { owner, member, digitalocean, porkbun, cloudflare } = await setup();
    for (const dryRun of [true, false]) {
      const res = await copy(owner, "cf-only.io", { to: "porkbun" }, dryRun);
      expect([res.statusCode, conflictReason(res)]).toEqual([409, "dns_zone_create_unsupported"]);
      expect((await copy(owner, "wines.com", { to: "porkbun", from: "porkbun" }, dryRun)).statusCode).toBe(400);
      expect((await copy(owner, "wines.com", { to: "nope" }, dryRun)).statusCode).toBe(404);
      expect((await copy(owner, "unknown.example", { to: "droplet" }, dryRun)).statusCode).toBe(404);
    }
    expect((await copy(member, "wines.com", { to: "droplet" })).statusCode).toBe(403);
    expect([writes(digitalocean), writes(porkbun), writes(cloudflare)]).toEqual([0, 0, 0]);
    expect((await actions()).some((a) => a === "dns.zone_copy")).toBe(false);
  });
});

describe("nameservers", () => {
  it("says what the registrar has, whether DNSSEC is on, what answers, and each connection's nameservers and whether it has the zone", async () => {
    const { owner } = await setup();
    const res = await getNs(owner, "wines.com");
    expect(res.statusCode, res.body).toBe(200);
    expect(dnsNameserversSchema.parse(res.json())).toEqual({
      zone: "wines.com",
      registrar: { connection: { id: expect.any(String), name: "porkbun" }, provider: "porkbun", nameservers: PB_NS, dnssec: false, error: null },
      answering: PB_NS,
      providers: [
        { connection: { id: expect.any(String), name: "porkbun" }, provider: "porkbun", holdsZone: true, nameservers: PB_NS, answering: true, error: null },
        { connection: { id: expect.any(String), name: "cf" }, provider: "cloudflare", holdsZone: false, nameservers: [], answering: false, error: null },
        { connection: { id: expect.any(String), name: "droplet" }, provider: "digitalocean", holdsZone: false, nameservers: DO_NS, answering: false, error: null },
      ],
    });
    const served = dnsNameserversSchema.parse((await getNs(owner, "served.dev")).json());
    expect(served.providers.filter((p) => p.answering).map((p) => p.connection.name)).toEqual(["cf"]);
    expect(served.providers.find((p) => p.provider === "cloudflare")!.nameservers).toEqual(CF_NS);
    expect(dnsNameserversSchema.parse((await getNs(owner, "signed.net")).json()).registrar!.dnssec).toBe(true);
    expect(dnsNameserversSchema.parse((await getNs(owner, "cf-only.io")).json()).registrar).toBeNull();
    expect((await getNs(owner, "unknown.example")).statusCode).toBe(404);
  });

  it("switches the nameservers to DigitalOcean once it has the zone: refused while it lacks a live record, then with force the zone is changed there", async () => {
    const { owner, porkbun } = await setup();
    await copy(owner, "wines.com", { to: "droplet" });
    for (const dryRun of [true, false]) {
      const refused = await setNs(owner, "wines.com", { to: "droplet" }, dryRun);
      expect([refused.statusCode, conflictReason(refused)]).toEqual([409, "dns_records_missing"]);
      expect(refused.body).toContain("DigitalOcean (droplet) lacks a record that answers for wines.com now, which would stop answering: TLSA _25._tcp.mail 3 1 1 abcd.");
      expect(refused.body).toContain("camp dns copy wines.com --to droplet");
    }
    expect(porkbun.seen.some((s) => s.path.includes("updateNs"))).toBe(false);

    const dry = await setNs(owner, "wines.com", { to: "droplet", force: true }, true);
    expect(dry.statusCode, dry.body).toBe(200);
    const plan = dryRunPlanSchema.parse(dry.json());
    expect(plan.summary).toBe(`Would set the nameservers of wines.com at Porkbun (porkbun) from ${PB_NS.join(", ")} to ${DO_NS.join(", ")}, DigitalOcean (droplet)'s.`);
    expect(plan.warnings[0]).toBe("TLSA _25._tcp.mail 3 1 1 abcd is answered now and missing at DigitalOcean (droplet).");
    expect(plan.warnings).toHaveLength(2); // the ALIAS counts as there: DigitalOcean answers the apex with its addresses
    expect(porkbun.ns.get("wines.com")).toEqual(PB_NS);

    const res = await setNs(owner, "wines.com", { to: "droplet", force: true });
    expect(res.statusCode, res.body).toBe(200);
    expect(dnsNameserversChangeSchema.parse(res.json())).toEqual({
      zone: "wines.com", registrar: { id: expect.any(String), name: "porkbun" }, before: PB_NS, nameservers: DO_NS, changed: true,
      to: { connection: { id: expect.any(String), name: "droplet" }, provider: "digitalocean" }, missing: ["TLSA _25._tcp.mail 3 1 1 abcd"],
    });
    expect(porkbun.ns.get("wines.com")).toEqual(DO_NS);
    expect((await zonesOf(owner, "droplet")).find((z) => z.name === "wines.com")).toMatchObject({ servedElsewhere: null, note: null });
    expect((await zonesOf(owner, "porkbun")).find((z) => z.name === "wines.com")).toMatchObject({ servedElsewhere: DO_NS.join(", ") });
    const event = (await t.db.select().from(auditEvent)).find((e) => e.action === "dns.nameservers_set")!;
    expect(event.detail).toEqual({ zone: "wines.com", registrar: "porkbun", before: PB_NS, nameservers: DO_NS, to: "droplet", provider: "digitalocean", missing: 1, forced: true });

    // A record added now goes to DigitalOcean, which answers, and is seen.
    const added = dnsRecordWrittenSchema.parse((await t.call(routes.dnsRecordsAdd, { as: owner, params: { zone: "wines.com" }, body: { name: "shop", type: "A", value: "203.0.113.9" } })).json());
    expect(added.notSeen).toBeNull();

    // Setting the same again sends nothing.
    const calls = porkbun.seen.filter((s) => s.path.includes("updateNs")).length;
    expect(dnsNameserversChangeSchema.parse((await setNs(owner, "wines.com", { to: "droplet" })).json()).changed).toBe(false);
    expect(porkbun.seen.filter((s) => s.path.includes("updateNs"))).toHaveLength(calls);
  });

  it("sets nameservers by name and names the connection they belong to, with force when that one lacks what answers now", async () => {
    const { owner, porkbun } = await setup();
    const refused = await setNs(owner, "served.dev", { nameservers: [...PB_NS].reverse() });
    expect([refused.statusCode, conflictReason(refused)]).toEqual([409, "dns_records_missing"]);
    expect(refused.body).toContain("Porkbun (porkbun) lacks 2 records that answer for served.dev now");
    const out = dnsNameserversChangeSchema.parse((await setNs(owner, "served.dev", { nameservers: [...PB_NS].reverse(), force: true })).json());
    expect(out).toMatchObject({ before: CF_NS, nameservers: PB_NS, changed: true, to: { connection: { name: "porkbun" } }, missing: ["A @ 203.0.113.5", "CNAME www served.dev"] });
    expect(porkbun.ns.get("served.dev")).toEqual(PB_NS);
  });

  it("sets nameservers no connected provider runs when Basecamp can read what answers now", async () => {
    const { owner, porkbun } = await setup();
    const host = ["ns1.example-host.net", "ns2.example-host.net"];
    const out = dnsNameserversChangeSchema.parse((await setNs(owner, "wines.com", { nameservers: host })).json());
    expect(out).toMatchObject({ before: PB_NS, nameservers: host, changed: true, to: null, missing: [] });
    expect(porkbun.ns.get("wines.com")).toEqual(host);
  });

  it("refuses to switch away from nameservers no connected provider runs, unless forced", async () => {
    const { owner, porkbun } = await setup();
    for (const dryRun of [true, false]) {
      const res = await setNs(owner, "parked.org", { to: "porkbun" }, dryRun);
      expect([res.statusCode, conflictReason(res)]).toEqual([409, "dns_answering_unknown"]);
      expect(res.body).toContain("ns1.example-host.net, ns2.example-host.net answer for parked.org now, and no connected provider with the zone runs them");
      expect(res.body).toContain("camp dns connect cloudflare");
    }
    expect(porkbun.seen.some((s) => s.path.includes("updateNs"))).toBe(false);
    const out = dnsNameserversChangeSchema.parse((await setNs(owner, "parked.org", { to: "porkbun", force: true })).json());
    expect(out).toMatchObject({ nameservers: PB_NS, changed: true, missing: [] });
    expect((await t.db.select().from(auditEvent)).find((e) => e.action === "dns.nameservers_set")!.detail).toMatchObject({ zone: "parked.org", forced: true });
  });

  it("refuses a target without the zone, DNSSEC on at the registry, a domain no registrar lists, and a request that names neither or both, changing nothing", async () => {
    const { owner, member, porkbun } = await setup();
    for (const dryRun of [true, false]) {
      const missing = await setNs(owner, "wines.com", { to: "droplet" }, dryRun);
      expect([missing.statusCode, conflictReason(missing)]).toEqual([409, "dns_zone_not_at_target"]);
      expect(missing.body).toContain("Copy the zone there first");
      const signed = await setNs(owner, "signed.net", { nameservers: DO_NS }, dryRun);
      expect([signed.statusCode, conflictReason(signed)]).toEqual([409, "dns_dnssec_on"]);
      expect(signed.body).toContain("Turn DNSSEC off");
      const orphan = await setNs(owner, "cf-only.io", { to: "cf" }, dryRun);
      expect([orphan.statusCode, conflictReason(orphan)]).toEqual([409, "dns_no_registrar"]);
      expect((await setNs(owner, "wines.com", {}, dryRun)).statusCode).toBe(400);
      expect((await setNs(owner, "wines.com", { to: "porkbun", nameservers: DO_NS }, dryRun)).statusCode).toBe(400);
    }
    expect((await setNs(member, "wines.com", { to: "porkbun" })).statusCode).toBe(403);
    expect((await getNs(member, "wines.com")).statusCode).toBe(403);
    expect(porkbun.seen.some((s) => s.path.includes("updateNs"))).toBe(false);
    expect((await actions()).some((a) => a === "dns.nameservers_set")).toBe(false);
  });
});

describe("a change that is not seen", () => {
  it("says so when a record is written into a zone other nameservers answer, and offers switching them to its provider", async () => {
    const { owner } = await setup();
    const dry = await t.call(routes.dnsRecordsAdd, { as: owner, params: { zone: "parked.org" }, body: { name: "www", type: "A", value: "203.0.113.9" }, query: { dryRun: true } });
    expect(dryRunPlanSchema.parse(dry.json()).warnings).toEqual(["ns1.example-host.net, ns2.example-host.net answer for this zone, not Porkbun, so the change would not be seen until the nameservers move."]);
    const res = await t.call(routes.dnsRecordsAdd, { as: owner, params: { zone: "parked.org" }, body: { name: "www", type: "A", value: "203.0.113.9" } });
    expect(res.statusCode, res.body).toBe(201);
    expect(dnsRecordWrittenSchema.parse(res.json()).notSeen).toEqual({
      answeredBy: "ns1.example-host.net, ns2.example-host.net", connection: { id: expect.any(String), name: "porkbun" }, provider: "porkbun", canSwitch: true,
      message: "parked.org is answered by ns1.example-host.net, ns2.example-host.net, not Porkbun, so this change is not seen yet. Switch the domain's nameservers to Porkbun (porkbun) to make it seen, or keep them as they are.",
    });
  });
});
