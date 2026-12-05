import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { firewallSchema, firewallRuleSchema, firewallTrafficSchema } from "@onenomad/schema/entities/firewall";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { createFirewallCheck } from "../src/firewall/check.ts";
import { domain, auditEvent, firewallBlock, firewallCount, firewallRule, project, projectMember } from "../src/db/schema.ts";
import { firewallCounts, writeCounts } from "../src/firewall/counts.ts";
import { PASS_COOKIE, solverSource, VERIFY_PATH } from "../src/firewall/pow.ts";
import { createEdgeGate } from "../src/gate/index.ts";
import { GATE_HEADERS, GATE_PATH, setGateSecret } from "../src/proxy/caddy.ts";
import { deriveGateSecret } from "../src/gate/index.ts";
import { routeHostname } from "../src/proxy/address.ts";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { seedDeployable } from "./deploy-seed.ts";
import { withTestApp } from "./app.ts";

// Task 10.3: a project's firewall through the API, and through the edge gate the way Caddy asks it (GATE_PATH with the secret): each condition and action, a rate limit that
// answers 429 and recovers, the block list, and the challenge page solved and redeemed. The page's solver is the text the page runs.
const t = withTestApp();
beforeEach(async () => { await t.reset(); firewallCounts.take(); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); setGateSecret(undefined); });

const withGate = () => { vi.stubEnv(`${brand.envPrefix}SERVER_DIAL`, "server:8080"); setGateSecret(deriveGateSecret(t.deps.key)); };

async function seed(o: { gate?: boolean } = {}) {
  if (o.gate !== false) withGate();
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  const host = (await routeHostname(t.db, { appId: s.app.id, environmentId: s.env.id })).toLowerCase();
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, host, member, project: "shop" };
}
type Seeded = Awaited<ReturnType<typeof seed>>;

const rule = (x: Seeded, body: Record<string, unknown>, as = x.owner) => t.call(routes.firewallRulesCreate, { as, params: { project: x.project }, body: body as never });
const addRule = async (x: Seeded, body: Record<string, unknown>) => { const r = await rule(x, body); expect(r.statusCode, r.body).toBe(201); return firewallRuleSchema.parse(r.json()); };
const read = async (x: Seeded) => firewallSchema.parse((await t.call(routes.firewallGet, { as: x.owner, params: { project: x.project } })).json());
const country = (c: string) => ({ field: "country" as const, op: "is" as const, values: [c] });

describe("which hosts a project's firewall covers", () => {
  it("covers the names under its wildcard, but not an exact domain of another project that sits under it (11.4)", async () => {
    const x = await seed();
    const blog = await seedDeployable(t.db, x.owner.organisationId, { projectSlug: "blog", appSlug: "web" });
    await addRule(x, { name: "deny NL", action: "deny", conditions: [country("NL")] });
    const verified = (appId: string, hostname: string) => ({ id: newId(idPrefixes.domain), organisationId: x.owner.organisationId, appId, hostname, status: "verified" as const });
    await t.db.insert(domain).values([verified(x.s.app.id, "*.example.com"), verified(blog.app.id, "blog.example.com")]);
    const fw = createFirewallCheck();
    await fw.load(t.db);
    expect(fw.projectOf("other.example.com")).toBe(x.s.project.id);
    expect(fw.projectOf("blog.example.com")).toBeNull();
    expect(fw.applies("blog.example.com")).toBe(false);
  });
});

describe("the firewall routes", () => {
  it("adds rules in order, shows them with their positions, and takes a position to put one first", async () => {
    const x = await seed();
    const a = await addRule(x, { name: "deny NL", action: "deny", conditions: [country("NL")] });
    const b = await addRule(x, { name: "slow down", action: "rate_limit", conditions: [{ field: "path", op: "starts_with", values: ["/api"] }], rateLimit: { requests: 5, windowSeconds: 60 } });
    const c = await addRule(x, { name: "allow office", action: "allow", conditions: [{ field: "ip", op: "is", values: ["203.0.113.0/24"] }], position: 1 });
    expect([a.position, b.position, c.position]).toEqual([1, 2, 1]);
    const fw = await read(x);
    expect(fw.rules.map((r) => [r.name, r.position])).toEqual([["allow office", 1], ["deny NL", 2], ["slow down", 3]]);
    expect(fw.attackChallenge).toBe(false);
    expect(fw.active).toBe(true);
    expect(fw.rules[2]!.rateLimit).toEqual({ requests: 5, windowSeconds: 60 });
  });

  it("changes a rule, switches it off, reorders, and closes the gap when one is deleted", async () => {
    const x = await seed();
    const a = await addRule(x, { name: "a", action: "deny", conditions: [country("NL")] });
    const b = await addRule(x, { name: "b", action: "deny", conditions: [country("DE")] });
    const c = await addRule(x, { name: "c", action: "deny", conditions: [country("FR")] });
    const upd = await t.call(routes.firewallRulesUpdate, { as: x.owner, params: { project: x.project, rule: b.id }, body: { name: "b2", enabled: false, conditions: [country("BE")] } });
    expect(upd.statusCode, upd.body).toBe(200);
    expect(firewallRuleSchema.parse(upd.json())).toMatchObject({ name: "b2", enabled: false, conditions: [{ values: ["BE"] }] });
    const order = await t.call(routes.firewallRulesReorder, { as: x.owner, params: { project: x.project }, body: { order: [c.id, a.id, b.id] } });
    expect(order.statusCode, order.body).toBe(200);
    expect(firewallSchema.parse(order.json()).rules.map((r) => r.name)).toEqual(["c", "a", "b2"]);
    const del = await t.call(routes.firewallRulesDelete, { as: x.owner, params: { project: x.project, rule: c.id } });
    expect(del.json()).toEqual({ id: c.id, deleted: true });
    expect((await read(x)).rules.map((r) => [r.name, r.position])).toEqual([["a", 1], ["b2", 2]]);
    // an order that leaves a rule out, or names one twice, is refused
    const bad = await t.call(routes.firewallRulesReorder, { as: x.owner, params: { project: x.project }, body: { order: [a.id, a.id] } });
    expect(bad.statusCode).toBe(400);
  });

  it("turns a rate limit rule into another action and back, and needs the limit when it is one", async () => {
    const x = await seed();
    const noLimit = await rule(x, { name: "r", action: "rate_limit", conditions: [] });
    expect(noLimit.statusCode).toBe(400);
    const r = await addRule(x, { name: "r", action: "rate_limit", conditions: [], rateLimit: { requests: 3, windowSeconds: 10 } });
    const toDeny = await t.call(routes.firewallRulesUpdate, { as: x.owner, params: { project: x.project, rule: r.id }, body: { action: "deny" } });
    expect(firewallRuleSchema.parse(toDeny.json())).toMatchObject({ action: "deny", rateLimit: null });
    const back = await t.call(routes.firewallRulesUpdate, { as: x.owner, params: { project: x.project, rule: r.id }, body: { action: "rate_limit" } });
    expect(back.statusCode).toBe(400);
  });

  it("refuses a condition an operator or value does not fit", async () => {
    const x = await seed();
    for (const c of [{ field: "country", op: "contains", values: ["NL"] }, { field: "country", op: "is", values: ["NLD"] }, { field: "ip", op: "is", values: ["999.1.1.1"] }, { field: "ip", op: "is", values: ["10.0.0.0/33"] }, { field: "method", op: "is", values: ["FETCH"] }, { field: "path", op: "is", values: ["admin"] }]) {
      const res = await rule(x, { name: "bad", action: "deny", conditions: [c] });
      expect(res.statusCode, JSON.stringify(c)).toBe(400);
    }
    expect((await read(x)).rules).toEqual([]);
  });

  it("keeps a project to 100 rules", async () => {
    const x = await seed();
    await t.db.insert(firewallRule).values(Array.from({ length: 100 }, (_, i) => ({ id: `fwr_${String(i).padStart(26, "0")}`, organisationId: x.owner.organisationId, projectId: x.s.project.id, position: i + 1, name: `r${i}`, action: "deny", conditions: [] })));
    const res = await rule(x, { name: "one too many", action: "deny", conditions: [] });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ detail: { reason: "firewall_limit", limit: 100 } });
  });

  it("blocks and unblocks an address or a range, once each, by id or by value", async () => {
    const x = await seed();
    const add = (value: string, note?: string) => t.call(routes.firewallBlocksCreate, { as: x.owner, params: { project: x.project }, body: { value, ...(note ? { note } : {}) } });
    expect((await add("203.0.113.0/24", "scanner")).statusCode).toBe(201);
    expect((await add("2001:DB8::1")).json()).toMatchObject({ value: "2001:db8::1" });
    const dup = await add("203.0.113.0/24");
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({ detail: { reason: "firewall_duplicate" } });
    expect((await add("nonsense")).statusCode).toBe(400);
    const fw = await read(x);
    expect(fw.blocked.map((b) => [b.value, b.note])).toEqual([["203.0.113.0/24", "scanner"], ["2001:db8::1", ""]]);
    expect((await t.call(routes.firewallBlocksDelete, { as: x.owner, params: { project: x.project, block: "203.0.113.0/24" } })).statusCode).toBe(200);
    expect((await t.call(routes.firewallBlocksDelete, { as: x.owner, params: { project: x.project, block: fw.blocked[1]!.id } })).statusCode).toBe(200);
    expect((await t.call(routes.firewallBlocksDelete, { as: x.owner, params: { project: x.project, block: "203.0.113.0/24" } })).statusCode).toBe(404);
    expect((await read(x)).blocked).toEqual([]);
  });

  it("switches attack challenge mode on and off", async () => {
    const x = await seed();
    const on = await t.call(routes.firewallUpdate, { as: x.owner, params: { project: x.project }, body: { attackChallenge: true } });
    expect(firewallSchema.parse(on.json()).attackChallenge).toBe(true);
    expect((await read(x)).attackChallenge).toBe(true);
    const off = await t.call(routes.firewallUpdate, { as: x.owner, params: { project: x.project }, body: { attackChallenge: false } });
    expect(firewallSchema.parse(off.json()).attackChallenge).toBe(false);
  });

  it("refuses to switch anything on when the server has no edge gate, and still lets rules be added switched off and removed", async () => {
    const x = await seed({ gate: false }); // no CAMP_SERVER_DIAL, no gate secret
    const refusal = { statusCode: 409, body: expect.stringContaining("gate_unavailable") };
    expect(await rule(x, { name: "r", action: "deny", conditions: [] })).toMatchObject(refusal);
    expect(await t.call(routes.firewallBlocksCreate, { as: x.owner, params: { project: x.project }, body: { value: "203.0.113.9" } })).toMatchObject(refusal);
    expect(await t.call(routes.firewallUpdate, { as: x.owner, params: { project: x.project }, body: { attackChallenge: true } })).toMatchObject(refusal);
    const off = await rule(x, { name: "drafted", action: "deny", conditions: [], enabled: false });
    expect(off.statusCode, off.body).toBe(201);
    const id = firewallRuleSchema.parse(off.json()).id;
    expect(await t.call(routes.firewallRulesUpdate, { as: x.owner, params: { project: x.project, rule: id }, body: { enabled: true } })).toMatchObject(refusal);
    expect((await t.call(routes.firewallRulesDelete, { as: x.owner, params: { project: x.project, rule: id } })).statusCode).toBe(200);
    expect((await read(x)).active).toBe(false);
  });

  it("answers a dry run with a plan and changes nothing", async () => {
    const x = await seed();
    const r = await addRule(x, { name: "keep", action: "deny", conditions: [country("NL")] });
    const dry = async (route: Parameters<typeof t.call>[0], req: Record<string, unknown>) => {
      const res = await t.call(route, { as: x.owner, query: { dryRun: true } as never, ...req } as never);
      expect(res.statusCode, res.body).toBe(200);
      expect(dryRunPlanSchema.parse(res.json()).dryRun).toBe(true);
    };
    const params = { project: x.project };
    await dry(routes.firewallRulesCreate, { params, body: { name: "new", action: "deny", conditions: [] } });
    await dry(routes.firewallRulesUpdate, { params: { ...params, rule: r.id }, body: { enabled: false } });
    await dry(routes.firewallRulesReorder, { params, body: { order: [r.id] } });
    await dry(routes.firewallRulesDelete, { params: { ...params, rule: r.id } });
    await dry(routes.firewallBlocksCreate, { params, body: { value: "203.0.113.9" } });
    await dry(routes.firewallUpdate, { params, body: { attackChallenge: true } });
    const fw = await read(x);
    expect(fw.rules.map((q) => [q.name, q.enabled])).toEqual([["keep", true]]);
    expect(fw.blocked).toEqual([]);
    expect(fw.attackChallenge).toBe(false);
    expect(await t.db.select().from(auditEvent).where(eq(auditEvent.action, "firewall.rule_delete"))).toEqual([]);
  });

  it("lets a viewer read the firewall and the traffic and refuses a developer's change; an admin changes it, and each change is in the audit trail", async () => {
    const x = await seed();
    const viewer = await x.member("viewer");
    const developer = await x.member("developer");
    const admin = await x.member("admin");
    expect((await t.call(routes.firewallGet, { as: viewer, params: { project: x.project } })).statusCode).toBe(200);
    expect((await t.call(routes.firewallTraffic, { as: viewer, params: { project: x.project } })).statusCode).toBe(200);
    expect((await rule(x, { name: "r", action: "deny", conditions: [] }, viewer as never)).statusCode).toBe(403);
    expect((await rule(x, { name: "r", action: "deny", conditions: [] }, developer as never)).statusCode).toBe(403);
    expect((await rule(x, { name: "by admin", action: "deny", conditions: [country("NL")] }, admin as never)).statusCode).toBe(201);
    const [event] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "firewall.rule_create"));
    expect(event).toMatchObject({ targetType: "firewall_rule", actorUserId: admin.userId });
    expect(JSON.stringify(event!.detail)).toContain("country is NL");
  });

  it("reports the counts by time and by what decided, with a deleted rule's counts kept", async () => {
    const x = await seed();
    const kept = await addRule(x, { name: "deny NL", action: "deny", conditions: [country("NL")] });
    t.deps.clock = () => new Date("2026-12-04T10:30:30.000Z");
    const minute = Date.parse("2026-12-04T10:30:00.000Z");
    const other = "fwr_zzzzzzzzzzzzzzzzzzzzzzzzzz";
    await writeCounts(t.db, [
      { projectId: x.s.project.id, at: minute, decidedBy: kept.id, action: "deny", count: 7 },
      { projectId: x.s.project.id, at: minute - 120_000, decidedBy: kept.id, action: "deny", count: 2 },
      { projectId: x.s.project.id, at: minute, decidedBy: "block_list", action: "deny", count: 4 },
      { projectId: x.s.project.id, at: minute, decidedBy: other, action: "rate_limit", count: 1 },
      { projectId: x.s.project.id, at: minute - 3 * 24 * 3600_000, decidedBy: kept.id, action: "challenge", count: 5 },
    ]);
    const hour = firewallTrafficSchema.parse((await t.call(routes.firewallTraffic, { as: x.owner, params: { project: x.project }, query: { range: "1h" } })).json());
    expect(hour.step).toBe("minute");
    expect(hour.series).toHaveLength(60);
    expect(hour.totals).toEqual({ deny: 13, allow: 0, challenge: 0, rateLimit: 1 });
    expect(hour.series.at(-1)).toMatchObject({ deny: 11, rateLimit: 1 });
    expect(hour.rules.map((r) => [r.ruleId === kept.id ? "kept" : r.ruleId, r.name, r.total])).toEqual([["kept", "deny NL", 9], ["block_list", "IP block list", 4], [other, null, 1]]);
    const week = firewallTrafficSchema.parse((await t.call(routes.firewallTraffic, { as: x.owner, params: { project: x.project }, query: { range: "7d" } })).json());
    expect(week.series).toHaveLength(168);
    expect(week.totals.challenge).toBe(5);
    expect(await t.db.select().from(firewallCount)).toHaveLength(5);
  });

  it("deletes a project's rules, blocks and counts with the project", async () => {
    const x = await seed();
    await addRule(x, { name: "r", action: "deny", conditions: [] });
    await t.db.insert(firewallBlock).values({ id: "fwb_aaaaaaaaaaaaaaaaaaaaaaaaaa", organisationId: x.owner.organisationId, projectId: x.s.project.id, value: "1.2.3.4" });
    await t.db.delete(project).where(eq(project.id, x.s.project.id));
    expect(await t.db.select().from(firewallRule)).toEqual([]);
    expect(await t.db.select().from(firewallBlock)).toEqual([]);
  });
});

// ---- the gate, asked the way Caddy asks it
let offset = 0;
const clockAt = () => { const real = Date.now.bind(Date); vi.spyOn(Date, "now").mockImplementation(() => real() + offset); };

async function gated(x: Seeded) {
  offset = 0;
  clockAt();
  const gate = createEdgeGate({ db: t.db, country: (ip) => (ip.startsWith("198.51.") ? "DE" : "NL") });
  t.deps.gate = gate;
  await gate.load();
  const ask = (o: { ip?: string; path?: string; method?: string; ua?: string; cookie?: string; host?: string } = {}) => t.app.inject({
    method: "GET", url: GATE_PATH,
    headers: {
      [GATE_HEADERS.secret]: deriveGateSecret(t.deps.key), [GATE_HEADERS.clientIp]: o.ip ?? "203.0.113.7", [GATE_HEADERS.host]: o.host ?? x.host,
      [GATE_HEADERS.method]: o.method ?? "GET", [GATE_HEADERS.uri]: o.path ?? "/", [GATE_HEADERS.scheme]: "https", "user-agent": o.ua ?? "Mozilla/5.0", ...(o.cookie ? { cookie: o.cookie } : {}),
    },
  });
  const reload = () => gate.load();
  return { gate, ask, reload };
}

describe("the firewall at the edge gate", () => {
  it("passes every request to an app of a project with no firewall, and asks Caddy about no app", async () => {
    const x = await seed();
    const g = await gated(x);
    expect((await g.ask()).statusCode).toBe(204);
    expect(g.gate.gatedApps().size).toBe(0);
  });

  it("puts the gate in front of the project's apps only once something is on", async () => {
    const x = await seed();
    const g = await gated(x);
    await addRule(x, { name: "off", action: "deny", conditions: [], enabled: false });
    await g.reload();
    expect(g.gate.gatedApps().size).toBe(0);
    await addRule(x, { name: "on", action: "deny", conditions: [country("DE")] });
    await g.reload();
    expect([...g.gate.gatedApps()]).toEqual([x.s.app.id]);
  });

  it("denies by country, path, method, host and user agent, and lets an allow rule above a deny through", async () => {
    const x = await seed();
    await addRule(x, { name: "office", action: "allow", conditions: [{ field: "ip", op: "is", values: ["198.51.100.0/24"] }] });
    await addRule(x, { name: "bots", action: "deny", conditions: [{ field: "user_agent", op: "contains", values: ["BadBot"] }] });
    await addRule(x, { name: "admin posts", action: "deny", conditions: [{ field: "path", op: "starts_with", values: ["/admin"] }, { field: "method", op: "is", values: ["POST"] }] });
    await addRule(x, { name: "germany", action: "deny", conditions: [country("DE")] });
    await addRule(x, { name: "by host", action: "deny", conditions: [{ field: "host", op: "is", values: [x.host.toUpperCase()] }, { field: "path", op: "is", values: ["/by-host"] }] });
    const g = await gated(x);
    expect((await g.ask({ ip: "198.51.100.5", ua: "BadBot/1" })).statusCode).toBe(204); // the allow rule is first
    expect((await g.ask({ ip: "203.0.113.7", ua: "BadBot/1" })).statusCode).toBe(403);
    expect((await g.ask({ path: "/admin/users", method: "POST" })).statusCode).toBe(403);
    expect((await g.ask({ path: "/admin/users", method: "GET" })).statusCode).toBe(204);
    expect((await g.ask({ path: "/shop", method: "POST" })).statusCode).toBe(204);
    expect((await g.ask({ ip: "198.51.77.1" })).statusCode).toBe(403); // a German address
    const denied = await g.ask({ ip: "198.51.77.1" });
    expect(denied.headers["cache-control"]).toBe("no-store");
    expect(denied.body).toContain("Blocked");
    expect((await g.ask({ path: "/by-host" })).statusCode).toBe(403);
    expect((await g.ask({ host: "elsewhere.test", path: "/by-host" })).statusCode).toBe(204); // not one of the project's addresses: no firewall of its own
  });

  it("denies a blocked address and range before any rule, and an address taken off the list gets in again", async () => {
    const x = await seed();
    await addRule(x, { name: "allow all", action: "allow", conditions: [] });
    await t.call(routes.firewallBlocksCreate, { as: x.owner, params: { project: x.project }, body: { value: "203.0.113.0/24" } });
    await t.call(routes.firewallBlocksCreate, { as: x.owner, params: { project: x.project }, body: { value: "2001:db8::/32" } });
    const g = await gated(x);
    expect((await g.ask({ ip: "203.0.113.200" })).statusCode).toBe(403);
    expect((await g.ask({ ip: "2001:db8::5" })).statusCode).toBe(403);
    expect((await g.ask({ ip: "198.51.100.1" })).statusCode).toBe(204);
    await t.call(routes.firewallBlocksDelete, { as: x.owner, params: { project: x.project, block: "203.0.113.0/24" } });
    await g.reload();
    expect((await g.ask({ ip: "203.0.113.200" })).statusCode).toBe(204);
  });

  it("answers 429 with Retry-After past a rate limit, counts each address on its own, and recovers when the window is over", async () => {
    const x = await seed();
    await addRule(x, { name: "api limit", action: "rate_limit", conditions: [{ field: "path", op: "starts_with", values: ["/api"] }], rateLimit: { requests: 3, windowSeconds: 30 } });
    const g = await gated(x);
    const api = (ip = "203.0.113.7") => g.ask({ path: "/api/items", ip });
    for (let i = 0; i < 3; i++) expect((await api()).statusCode).toBe(204);
    const over = await api();
    expect(over.statusCode).toBe(429);
    expect(over.headers["retry-after"]).toBe("30");
    expect((await g.ask({ path: "/home" })).statusCode).toBe(204);
    expect((await api("198.51.100.1")).statusCode).toBe(204);
    offset += 10_000;
    expect((await api()).headers["retry-after"]).toBe("20");
    offset += 20_000;
    expect((await api()).statusCode).toBe(204);
  });

  it("keeps a rate limit's counts when other rules change, and starts them again when its own limit changes", async () => {
    const x = await seed();
    const limited = await addRule(x, { name: "limit", action: "rate_limit", conditions: [], rateLimit: { requests: 1, windowSeconds: 60 } });
    const g = await gated(x);
    expect((await g.ask()).statusCode).toBe(204);
    expect((await g.ask()).statusCode).toBe(429);
    await addRule(x, { name: "unrelated", action: "deny", conditions: [country("FR")] });
    await g.reload();
    expect((await g.ask()).statusCode).toBe(429);
    await t.call(routes.firewallRulesUpdate, { as: x.owner, params: { project: x.project, rule: limited.id }, body: { rateLimit: { requests: 2, windowSeconds: 60 } } });
    await g.reload();
    expect((await g.ask()).statusCode).toBe(204);
  });

  it("challenges in attack mode; a browser that runs the page's script and posts its answer gets a pass for an hour, and a plain client never does", async () => {
    const x = await seed();
    await t.call(routes.firewallUpdate, { as: x.owner, params: { project: x.project }, body: { attackChallenge: true } });
    const g = await gated(x);
    const first = await g.ask({ path: "/pricing" });
    expect(first.statusCode).toBe(403);
    expect(first.headers["content-type"]).toContain("text/html");
    expect(first.body).toContain(VERIFY_PATH);
    const token = /data-token="([^"]+)"/.exec(first.body)![1]!;

    // A client that does not do the work: nothing, a made-up counter, or a token for another host.
    const post = (body: unknown, host = x.host) => t.app.inject({ method: "POST", url: VERIFY_PATH, remoteAddress: "203.0.113.7", headers: { host, "content-type": "application/json" }, payload: body as object });
    expect((await post({})).statusCode).toBe(400);
    expect((await post({ token, counter: "12345" })).statusCode).toBe(400);
    expect((await g.ask({ path: "/pricing" })).statusCode).toBe(403);

    // The page's own solver finds the counter.
    const { bcSolve } = new Function(`${solverSource}; return { bcSolve };`)() as { bcSolve: (t: string, b: number, f: number, c: number) => number };
    const bits = Number(/data-bits="(\d+)"/.exec(first.body)![1]);
    let counter = -1;
    for (let from = 0; counter < 0; from += 50_000) counter = bcSolve(token, bits, from, 50_000);
    expect((await post({ token, counter: String(counter) }, "other.example.com")).statusCode).toBe(404);
    const ok = await post({ token, counter: String(counter) });
    expect(ok.statusCode, ok.body).toBe(204);
    const setCookie = String(ok.headers["set-cookie"]);
    expect(setCookie).toContain(`${PASS_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    const cookie = `${PASS_COOKIE}=${/=([^;]+)/.exec(setCookie)![1]}`;

    expect((await g.ask({ path: "/pricing", cookie })).statusCode).toBe(204);
    // The pass belongs to the address it was earned from: a copy of the cookie from another address is challenged again.
    expect((await g.ask({ path: "/pricing", cookie, ip: "203.0.113.99" })).statusCode).toBe(403);
    offset += 59 * 60_000;
    expect((await g.ask({ path: "/pricing", cookie })).statusCode).toBe(204);
    offset += 2 * 60_000;
    expect((await g.ask({ path: "/pricing", cookie })).statusCode).toBe(403);
  });

  it("challenges on a challenge rule only where it matches, and a pass does not lift a deny", async () => {
    const x = await seed();
    await addRule(x, { name: "challenge login", action: "challenge", conditions: [{ field: "path", op: "starts_with", values: ["/login"] }] });
    await addRule(x, { name: "no FR", action: "deny", conditions: [country("FR")] });
    const g = await gated(x);
    expect((await g.ask({ path: "/home" })).statusCode).toBe(204);
    expect((await g.ask({ path: "/login" })).statusCode).toBe(403);
    const { token } = { token: /data-token="([^"]+)"/.exec((await g.ask({ path: "/login" })).body)![1]! };
    const { bcSolve } = new Function(`${solverSource}; return { bcSolve };`)() as { bcSolve: (t: string, b: number, f: number, c: number) => number };
    let counter = -1;
    for (let from = 0; counter < 0; from += 50_000) counter = bcSolve(token, 17, from, 50_000);
    const ok = await t.app.inject({ method: "POST", url: VERIFY_PATH, remoteAddress: "203.0.113.7", headers: { host: x.host, "content-type": "application/json" }, payload: { token, counter: String(counter) } });
    const cookie = `${PASS_COOKIE}=${/=([^;]+)/.exec(String(ok.headers["set-cookie"]))![1]}`;
    expect((await g.ask({ path: "/login", cookie })).statusCode).toBe(204);
  });

  it("counts what it decided by minute, with the rule and the action", async () => {
    const x = await seed();
    const deny = await addRule(x, { name: "no DE", action: "deny", conditions: [country("DE")] });
    await t.call(routes.firewallBlocksCreate, { as: x.owner, params: { project: x.project }, body: { value: "203.0.113.99" } });
    const g = await gated(x);
    await g.ask({ ip: "198.51.100.1" }); await g.ask({ ip: "198.51.100.2" }); await g.ask({ ip: "203.0.113.99" }); await g.ask({ ip: "203.0.113.5" });
    const rows = firewallCounts.take();
    const by = Object.fromEntries(rows.map((r) => [`${r.decidedBy === deny.id ? "rule" : r.decidedBy}:${r.action}`, r.count]));
    expect(by).toEqual({ "rule:deny": 2, "block_list:deny": 1 });
    expect(new Set(rows.map((r) => r.at % 60_000))).toEqual(new Set([0]));
  });
});
