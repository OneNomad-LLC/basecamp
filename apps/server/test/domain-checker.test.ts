import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { domainListSchema, domainVerifiedSchema, accountDomainListSchema } from "@onenomad/schema/entities/domain";
import { routes } from "@onenomad/schema/routes/registry";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { appEvent, auditEvent, domain, server } from "../src/db/schema.ts";
import { checkDueDomains, checkEvery, startDomainChecker } from "../src/domains/checker.ts";
import type { Resolver } from "../src/domains/dns.ts";
import { deliverPending } from "../src/notify/deliver.ts";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";
import { startReceiver } from "./receivers.ts";

// Domains that check themselves (task 11.3), against a real Postgres with a stub resolver and a fake clock. Caddy is not involved: the route sync is a stub that counts.
const SERVER_IP = "203.0.113.10";
const t = withTestApp();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let now = new Date("2026-12-05T10:00:00.000Z");
const advance = (ms: number) => { now = new Date(now.getTime() + ms); };

// What DNS says right now, and whether it can be read at all.
const dnsA: Record<string, string[]> = {};
let unreadable = false;
const resolver: Resolver = {
  resolve4: async (n) => {
    if (unreadable) throw Object.assign(new Error("slow"), { code: "ETIMEOUT" });
    if (!dnsA[n]) throw Object.assign(new Error("no"), { code: "ENOTFOUND" });
    return dnsA[n];
  },
  resolveCname: async () => { throw Object.assign(new Error("no"), { code: "ENODATA" }); },
};

let synced: string[] = [];
let lookups = 0;
const deps = () => ({ db: t.db, config: { caddyAdminUrl: "http://127.0.0.1:1", appsDomain: null }, clock: () => now, resolver: { resolve4: (n: string) => { lookups++; return resolver.resolve4(n); }, resolveCname: resolver.resolveCname } as Resolver, sync: async (appId: string) => { synced.push(appId); } });

beforeEach(async () => {
  await t.reset();
  now = new Date("2026-12-05T10:00:00.000Z");
  for (const k of Object.keys(dnsA)) delete dnsA[k];
  unreadable = false; synced = []; lookups = 0;
});

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  await t.db.update(server).set({ address: SERVER_IP }).where(eq(server.id, s.app.serverId));
  const add = async (hostname: string, over: Partial<typeof domain.$inferInsert> = {}) => {
    const id = newId(idPrefixes.domain);
    await t.db.insert(domain).values({ id, organisationId: owner.organisationId, appId: s.app.id, hostname, createdAt: now, ...over });
    return id;
  };
  const row = async (id: string) => (await t.db.select().from(domain).where(eq(domain.id, id)))[0]!;
  const events = async () => (await t.db.select().from(appEvent).orderBy(appEvent.createdAt)).map((e) => e.type);
  return { owner, s, add, row, events };
}

describe("the check schedule", () => {
  const at = (status: string, ageMs: number) => checkEvery({ status, createdAt: new Date(now.getTime() - ageMs) }, now);
  it("pending: every minute for the first hour, every 15 minutes for 14 days after it, then hourly; verified: hourly", () => {
    expect(at("pending", 0)).toBe(MINUTE);
    expect(at("pending", HOUR - 1)).toBe(MINUTE);
    expect(at("pending", HOUR)).toBe(15 * MINUTE);
    expect(at("pending", HOUR + 14 * 24 * HOUR - 1)).toBe(15 * MINUTE);
    expect(at("pending", HOUR + 14 * 24 * HOUR)).toBe(HOUR);
    expect(at("verified", 0)).toBe(HOUR);
    expect(at("verified", 30 * 24 * HOUR)).toBe(HOUR);
  });

  it("a pass checks a domain when its time has come and not before", async () => {
    const x = await seed();
    await x.add("shop.example.com");
    expect(await checkDueDomains(deps())).toBe(1); // never checked: now
    expect(await checkDueDomains(deps())).toBe(0);
    advance(MINUTE - 1);
    expect(await checkDueDomains(deps())).toBe(0);
    advance(1);
    expect(await checkDueDomains(deps())).toBe(1);
    advance(HOUR); // past the first hour: every 15 minutes
    expect(await checkDueDomains(deps())).toBe(1);
    advance(15 * MINUTE - 1);
    expect(await checkDueDomains(deps())).toBe(0);
    advance(1);
    expect(await checkDueDomains(deps())).toBe(1);
  });
});

describe("a pending domain", () => {
  it("verifies itself at the first check after its record appears, audited as done by the server, and has its routes set", async () => {
    const x = await seed();
    const id = await x.add("shop.example.com");
    await checkDueDomains(deps());
    let d = await x.row(id);
    expect(d).toMatchObject({ status: "pending", lastCheckPassed: false, verifiedAt: null });
    expect(d.lastCheckMessage).toContain("No DNS record");
    expect(synced).toEqual([]);

    dnsA["shop.example.com"] = [SERVER_IP];
    advance(30 * 1000);
    expect(await checkDueDomains(deps())).toBe(0); // not due yet: the record is there but nobody looks
    advance(MINUTE);
    await checkDueDomains(deps());
    d = await x.row(id);
    expect(d).toMatchObject({ status: "verified", lastCheckPassed: true, lastCheckFound: [`A ${SERVER_IP}`], misconfiguredSince: null });
    expect(d.verifiedAt).toEqual(now);
    expect(synced).toEqual([x.s.app.id]);
    const [audit] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "domain.verify"));
    expect(audit).toMatchObject({ origin: "server", targetId: id });
    expect(await x.events()).toEqual([]); // becoming right is not news
  });

  it("is not changed by an answer that could not be read", async () => {
    const x = await seed();
    const id = await x.add("shop.example.com");
    unreadable = true;
    await checkDueDomains(deps());
    expect(await x.row(id)).toMatchObject({ status: "pending", lastCheckPassed: false });
  });
});

describe("a verified domain whose DNS moves", () => {
  async function verified(x: Awaited<ReturnType<typeof seed>>) {
    dnsA["shop.example.com"] = [SERVER_IP];
    const id = await x.add("shop.example.com", { status: "verified", verifiedAt: now });
    await checkDueDomains(deps());
    expect(await x.row(id)).toMatchObject({ status: "verified", lastCheckPassed: true, misconfiguredSince: null });
    return id;
  }

  it("is flagged and announced once, keeps its status (and so its route), and recovers with one recovery", async () => {
    const x = await seed();
    const id = await verified(x);
    synced = [];

    dnsA["shop.example.com"] = ["198.51.100.7"];
    for (let i = 0; i < 4; i++) { advance(HOUR); await checkDueDomains(deps()); } // four hours wrong: one event
    const moved = await x.row(id);
    expect(moved).toMatchObject({ status: "verified", lastCheckPassed: false, lastCheckFound: ["A 198.51.100.7"] });
    expect(moved.misconfiguredSince).not.toBeNull();
    expect(moved.lastCheckMessage).toContain(SERVER_IP);
    expect(await x.events()).toEqual(["domain.misconfigured"]);
    const [flag] = await t.db.select().from(appEvent);
    expect(flag).toMatchObject({ projectId: x.s.project.id, appId: x.s.app.id, subjectId: id });
    expect(flag!.detail).toMatchObject({ hostname: "shop.example.com", found: ["A 198.51.100.7"], record: `A shop.example.com ${SERVER_IP}` });
    expect(synced).toEqual([]); // nothing touches its route while it is wrong

    dnsA["shop.example.com"] = [SERVER_IP];
    advance(HOUR); await checkDueDomains(deps());
    for (let i = 0; i < 3; i++) { advance(HOUR); await checkDueDomains(deps()); }
    expect(await x.row(id)).toMatchObject({ status: "verified", lastCheckPassed: true, misconfiguredSince: null });
    expect(await x.events()).toEqual(["domain.misconfigured", "domain.recovered"]);
    const [recovered] = await t.db.select().from(appEvent).where(eq(appEvent.type, "domain.recovered"));
    expect(recovered!.detail).toMatchObject({ hostname: "shop.example.com" });
    expect(Number((recovered!.detail as { downMs: number }).downMs)).toBeGreaterThanOrEqual(HOUR);
  });

  it("an answer that could not be read neither flags it nor clears the flag", async () => {
    const x = await seed();
    const id = await verified(x);
    unreadable = true;
    advance(HOUR); await checkDueDomains(deps());
    expect(await x.row(id)).toMatchObject({ misconfiguredSince: null, lastCheckPassed: false });
    expect(await x.events()).toEqual([]);
    unreadable = false;
    dnsA["shop.example.com"] = ["198.51.100.7"];
    advance(HOUR); await checkDueDomains(deps());
    unreadable = true;
    advance(HOUR); await checkDueDomains(deps());
    expect((await x.row(id)).misconfiguredSince).not.toBeNull();
    expect(await x.events()).toEqual(["domain.misconfigured"]);
  });

  it("reaches the existing channels once for each, and the API shows the check and the flag", async () => {
    const x = await seed();
    const id = await verified(x);
    const r = await startReceiver();
    try {
      await t.db.insert((await import("../src/db/schema.ts")).notificationSetting).values({ organisationId: x.owner.organisationId, allowPrivateWebhookTargets: true });
      const made = await t.call(routes.notificationsCreate, { as: x.owner, params: { project: "shop" }, body: { name: "pager", kind: "webhook", url: r.url, format: "json" } });
      expect(made.statusCode, made.body).toBe(201); // no events given: it hears about all of them
      const send = () => deliverPending({ db: t.db, key: t.deps.key, clock: () => now, baseUrl: "https://basecamp.example.test" });

      dnsA["shop.example.com"] = ["198.51.100.7"];
      advance(HOUR); await checkDueDomains(deps()); await send();
      advance(HOUR); await checkDueDomains(deps()); await send();
      expect(r.requests.map((q) => JSON.parse(q.body).event)).toEqual(["domain.misconfigured"]);
      expect(r.json(0)).toMatchObject({ title: "Invalid configuration: shop.example.com", url: "https://basecamp.example.test/projects/" + x.s.project.slug + "/apps/web/domains" });

      const listed = domainListSchema.parse((await t.call(routes.domainsList, { as: x.owner, params: { project: "shop", app: "web" } })).json());
      expect(listed.items[0]).toMatchObject({ misconfiguredSince: expect.any(String), check: { passed: false, found: ["A 198.51.100.7"] } });
      const all = accountDomainListSchema.parse((await t.call(routes.domainsListAll, { as: x.owner, query: {} })).json());
      expect(all.items[0]).toMatchObject({ misconfiguredSince: expect.any(String), check: { passed: false } });

      dnsA["shop.example.com"] = [SERVER_IP];
      advance(HOUR); await checkDueDomains(deps()); await send();
      expect(r.requests.map((q) => JSON.parse(q.body).event)).toEqual(["domain.misconfigured", "domain.recovered"]);
      void id;
    } finally {
      await r.close();
    }
  });

  it("pressing Verify checks the same way: the answer carries no checker note and the flag is set by it too", async () => {
    const x = await seed();
    await verified(x);
    t.deps.resolver = resolver;
    dnsA["shop.example.com"] = ["198.51.100.7"];
    const res = await t.call(routes.domainsVerify, { as: x.owner, params: { project: "shop", app: "web", domain: "shop.example.com" } });
    expect(res.statusCode, res.body).toBe(200);
    const body = domainVerifiedSchema.parse(res.json());
    expect(body.check).not.toHaveProperty("unreadable");
    expect(body.check.passed).toBe(false);
    expect(body.domain.misconfiguredSince).not.toBeNull();
    expect(await x.events()).toEqual(["domain.misconfigured"]);
  });
});

describe("the checker job", () => {
  it("checks many domains a few at a time, and passes never overlap", async () => {
    const x = await seed();
    for (let i = 0; i < 12; i++) await x.add(`site${i}.example.com`);
    let active = 0;
    let peak = 0;
    const slow: Resolver = { resolve4: async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 15)); active--; throw Object.assign(new Error("no"), { code: "ENOTFOUND" }); }, resolveCname: async () => { throw Object.assign(new Error("no"), { code: "ENODATA" }); } };
    const job = startDomainChecker({ ...deps(), resolver: slow, holder: "test", manual: true, concurrency: 3 });
    await Promise.all([job.tick(), job.tick(), job.tick()]); // two of these join the first
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
    expect((await t.db.select().from(domain)).filter((d) => d.lastCheckedAt)).toHaveLength(12);
    await job.stop();
    void lookups;
  });

  it("a second process does not check while the first holds the lease", async () => {
    const x = await seed();
    await x.add("shop.example.com");
    const a = startDomainChecker({ ...deps(), holder: "a", manual: true });
    const b = startDomainChecker({ ...deps(), holder: "b", manual: true });
    await a.tick();
    await t.db.update(domain).set({ lastCheckedAt: null }); // due again at once, but a still holds the lease
    const before = lookups;
    await b.tick();
    expect(lookups).toBe(before);
    await a.stop(); await b.stop();
  });
});
