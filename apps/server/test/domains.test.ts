import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountDomainListSchema, domainListSchema, domainSchema, domainVerifiedSchema } from "@onenomad/schema/entities/domain";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, domain, projectMember, server } from "../src/db/schema.ts";
import type { Resolver } from "../src/domains/dns.ts";
import { containerName } from "../src/deploy/names.ts";
import { docker } from "../src/docker/client.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { ensureBaseConfig, getDomainRoute } from "../src/proxy/caddy.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";
import { withTestApp, type Credentials } from "./app.ts";

// Custom domains through the API (task 2.5), against a real Postgres and a real Caddy, with the resolver stubbed.
const CADDY_IMAGE = "caddy:2.11.2-alpine";
const BASE = "busybox:1.36";
const SERVER_IP = "203.0.113.10";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-domapi-${sfx}`;
const started: string[] = [];
let adminUrl = "";
let httpPort = 0;

// What DNS says right now. A test sets it before it verifies.
const dnsA: Record<string, string[]> = {};
const dnsCname: Record<string, string> = {};
const resolver: Resolver = {
  resolve4: async (n) => { if (!dnsA[n]) throw Object.assign(new Error("no"), { code: "ENOTFOUND" }); return dnsA[n]; },
  resolveCname: async (n) => { if (!dnsCname[n]) throw Object.assign(new Error("no"), { code: "ENODATA" }); return [dnsCname[n]]; },
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = (host: string) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: httpPort, headers: { host }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim() }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    req.end();
  });

async function runContainer(name: string, cmd: string, extra: Record<string, unknown> = {}) {
  const c = await docker().createContainer({ name, Image: extra.image as string ?? BASE, Cmd: ["sh", "-c", cmd], ...extra, HostConfig: { NetworkMode: net, ...((extra.HostConfig as object) ?? {}) } });
  started.push(c.id);
  await c.start();
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
    await ensureNetwork(net);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await runContainer(`nd-test-domapi-caddy-${sfx}`, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      image: CADDY_IMAGE, ExposedPorts: { "2019/tcp": {}, "80/tcp": {} },
      HostConfig: { PortBindings: { "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }], "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }] } },
    });
    for (let i = 0; ; i++) {
      if (await fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false)) break;
      if (i > 100) throw new Error("Caddy did not start");
      await sleep(200);
    }
    await ensureBaseConfig({ adminUrl });
    t.deps.config.caddyAdminUrl = adminUrl;
    t.deps.resolver = resolver;
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 120_000);

async function cleanup() {
  await Promise.allSettled(started.map((id) => docker().getContainer(id).remove({ force: true })));
  await removeNetwork(net).catch(() => undefined);
}
afterAll(cleanup);

beforeEach(async () => {
  await t.reset();
  for (const k of Object.keys(dnsA)) delete dnsA[k];
  for (const k of Object.keys(dnsCname)) delete dnsCname[k];
  t.deps.config.appsDomain = null;
});

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  await t.db.update(server).set({ address: SERVER_IP }).where(eq(server.id, s.app.serverId));
  const member = async (role: ProjectRole) => {
    const u = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: u.userId, role });
    return u;
  };
  return { owner, s, member };
}
const params = { project: "shop", app: "web" };
const add = (as: Credentials, hostname: string, query: { dryRun?: boolean } = {}, p = params) => t.call(routes.domainsAdd, { as, params: p, body: { hostname }, query });
const verify = (as: Credentials, name: string, query: { dryRun?: boolean } = {}, p = params) => t.call(routes.domainsVerify, { as, params: { ...p, domain: name }, query });
const remove = (as: Credentials, name: string, query: { dryRun?: boolean } = {}, p = params) => t.call(routes.domainsRemove, { as, params: { ...p, domain: name }, query });
const list = (as: Credentials, p = params) => t.call(routes.domainsList, { as, params: p });
const actions = async () => (await t.db.select({ action: auditEvent.action }).from(auditEvent)).map((r) => r.action).filter((a) => a.startsWith("domain."));

describe("adding a domain", () => {
  it("answers with the A record to create, pending, over http in IP mode, and audits it", async () => {
    const { owner } = await seed();
    const res = await add(owner, "Shop.Example.com");
    expect(res.statusCode, res.body).toBe(201);
    const d = domainSchema.parse(res.json());
    expect(d).toMatchObject({ hostname: "shop.example.com", status: "pending", verifiedAt: null, url: "http://shop.example.com", alternative: null, record: { type: "A", name: "shop.example.com", value: SERVER_IP } });
    expect(await actions()).toEqual(["domain.add"]);
    expect(domainListSchema.parse((await list(owner)).json()).items.map((i) => i.hostname)).toEqual(["shop.example.com"]);
  });

  it("in domain mode a subdomain also gets the CNAME to the app's automatic address, an apex name does not, and the address is https", async () => {
    const { owner } = await seed();
    t.deps.config.appsDomain = "apps.example.net";
    await t.db.update(server).set({ wildcardDomain: "apps.example.net" });
    const sub = domainSchema.parse((await add(owner, "shop.example.com")).json());
    expect(sub.alternative).toEqual({ type: "CNAME", name: "shop.example.com", value: "web-shop.apps.example.net" });
    expect(sub.record.value).toBe(SERVER_IP);
    expect(sub.url).toBe("https://shop.example.com");
    const apex = domainSchema.parse((await add(owner, "example.org")).json());
    expect(apex.alternative).toBeNull();
  });

  it("refuses a wildcard, an IP address, the platform's own names and a server with no IPv4 address", async () => {
    const { owner, s } = await seed();
    t.deps.config.appsDomain = "apps.example.net";
    const issues = async (name: string) => {
      const res = await add(owner, name);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
      return JSON.stringify(res.json());
    };
    expect(await issues("*.example.com")).toMatch(/wildcard/i);
    expect(await issues("203.0.113.5")).toMatch(/IP address/);
    expect(await issues("nomad.test")).toMatch(/platform itself/); // the server's own host
    expect(await issues("apps.example.net")).toMatch(/platform itself/);
    expect(await issues("anything.apps.example.net")).toMatch(/platform itself/);
    expect(await issues("web-shop.203-0-113-10.sslip.io")).toMatch(/automatic addresses/);
    await t.db.update(server).set({ address: "deploy.internal.example" }).where(eq(server.id, s.app.serverId));
    const res = await add(owner, "shop.example.com");
    expect(res.statusCode).toBe(400);
    expect(res.json().detail).toMatchObject({ reason: "server_address" });
    expect(await t.db.select().from(domain)).toEqual([]);
  });

  it("a name belongs to one app: a second add elsewhere is a conflict that names nothing, the same app is told it has it", async () => {
    const { owner, s } = await seed();
    const other = await t.call(routes.appsCreate, { as: owner, params: { project: "shop" }, body: { name: "Second" } as never });
    expect(other.statusCode).toBe(201);
    expect((await add(owner, "shop.example.com")).statusCode).toBe(201);
    const elsewhere = await add(owner, "SHOP.example.com", {}, { project: "shop", app: "second" });
    expect(elsewhere.statusCode).toBe(409);
    expect(elsewhere.json().detail).toMatchObject({ reason: "domain_taken" });
    expect(elsewhere.body).not.toMatch(/web|second|shop\.example/i);
    const again = await add(owner, "shop.example.com");
    expect(again.statusCode).toBe(409);
    expect(again.json().detail).toMatchObject({ reason: "domain_exists" });
    expect(await t.db.select().from(domain)).toHaveLength(1);
    expect(s.app.slug).toBe("web");
  });

  it("a dry run says what would happen and writes nothing, not even an audit row", async () => {
    const { owner } = await seed();
    const res = await add(owner, "shop.example.com", { dryRun: true });
    expect(res.statusCode).toBe(200);
    expect(dryRunPlanSchema.parse(res.json()).wouldDo[0]).toMatchObject({ action: "add domain", detail: { record: `A shop.example.com ${SERVER_IP}` } });
    expect(await t.db.select().from(domain)).toEqual([]);
    expect(await actions()).toEqual([]);
  });
});

describe("verifying a domain", () => {
  it("stays pending and says what DNS returned against what was expected: a wrong address, nothing at all", async () => {
    const { owner } = await seed();
    await add(owner, "shop.example.com");
    dnsA["shop.example.com"] = ["198.51.100.7"];
    const wrong = domainVerifiedSchema.parse((await verify(owner, "shop.example.com")).json());
    expect(wrong.domain.status).toBe("pending");
    expect(wrong.check).toMatchObject({ passed: false, found: ["A 198.51.100.7"] });
    expect(wrong.check.expected).toContain(SERVER_IP);
    delete dnsA["shop.example.com"];
    const none = domainVerifiedSchema.parse((await verify(owner, "shop.example.com")).json());
    expect(none.check).toMatchObject({ passed: false, found: [] });
    expect((await t.db.select().from(domain))[0]!.status).toBe("pending");
    expect(await getDomainRoute("shop.example.com", { adminUrl })).toBeNull();
    expect(await actions()).toEqual(["domain.add"]);
  });

  it("on a pass becomes verified, and with a live version routes it to that container; a second verify changes nothing", async () => {
    const { owner, s } = await seed();
    await add(owner, "shop.example.com");
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await runContainer(containerName(dep.id), "mkdir /www && echo LIVE > /www/index.html && exec httpd -f -p 3000 -h /www");
    dnsA["shop.example.com"] = [SERVER_IP];
    const res = await verify(owner, "shop.example.com");
    expect(res.statusCode, res.body).toBe(200);
    const v = domainVerifiedSchema.parse(res.json());
    expect(v.check.passed).toBe(true);
    expect(v.domain).toMatchObject({ status: "verified" });
    expect(v.domain.verifiedAt).not.toBeNull();
    expect(v.check.message).toMatch(/plain http/);
    expect(await getDomainRoute("shop.example.com", { adminUrl })).toEqual({ hostname: "shop.example.com", upstream: `${containerName(dep.id)}:3000`, deploymentId: dep.id });
    for (let i = 0; i < 20; i++) {
      const r = await get("shop.example.com").catch(() => null);
      if (r?.body === "LIVE") break;
      await sleep(200);
    }
    expect(await get("shop.example.com")).toEqual({ status: 200, body: "LIVE" });
    const firstAt = v.domain.verifiedAt;
    expect(domainVerifiedSchema.parse((await verify(owner, "shop.example.com")).json()).domain.verifiedAt).toBe(firstAt);
    expect(await actions()).toEqual(["domain.add", "domain.verify", "domain.verify"]);
  }, 60_000);

  it("a CNAME to the app's automatic address passes in domain mode, and its answer says a certificate is requested", async () => {
    const { owner } = await seed();
    t.deps.config.appsDomain = "apps.example.net";
    await t.db.update(server).set({ wildcardDomain: "apps.example.net" });
    await add(owner, "shop.example.com");
    dnsCname["shop.example.com"] = "web-shop.apps.example.net";
    const v = domainVerifiedSchema.parse((await verify(owner, "shop.example.com")).json());
    expect(v.check).toMatchObject({ passed: true, found: ["CNAME web-shop.apps.example.net"] });
    expect(v.check.message).toMatch(/certificate/i);
    expect(v.domain.status).toBe("verified");
  });

  it("verified with nothing live has no route yet, and an unknown name is not found", async () => {
    const { owner } = await seed();
    await add(owner, "shop.example.com");
    dnsA["shop.example.com"] = [SERVER_IP];
    expect(domainVerifiedSchema.parse((await verify(owner, "shop.example.com")).json()).domain.status).toBe("verified");
    expect(await getDomainRoute("shop.example.com", { adminUrl })).toBeNull();
    expect((await verify(owner, "nothing.example.com")).statusCode).toBe(404);
  });

  it("a dry run looks at nothing and changes nothing", async () => {
    const { owner } = await seed();
    await add(owner, "shop.example.com");
    dnsA["shop.example.com"] = [SERVER_IP];
    const res = await verify(owner, "shop.example.com", { dryRun: true });
    expect(dryRunPlanSchema.parse(res.json()).wouldDo.map((w) => w.action)).toEqual(["check dns", "verify domain", "route domain"]);
    expect((await t.db.select().from(domain))[0]!.status).toBe("pending");
  });
});

describe("removing a domain", () => {
  it("drops the route and the row, audits it, and the name can be added again", async () => {
    const { owner, s } = await seed();
    await add(owner, "shop.example.com");
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await runContainer(containerName(dep.id), "exec sleep 600");
    dnsA["shop.example.com"] = [SERVER_IP];
    await verify(owner, "shop.example.com");
    expect(await getDomainRoute("shop.example.com", { adminUrl })).not.toBeNull();

    const plan = await remove(owner, "shop.example.com", { dryRun: true });
    expect(dryRunPlanSchema.parse(plan.json()).wouldDo[0]).toMatchObject({ action: "remove domain" });
    expect(await t.db.select().from(domain)).toHaveLength(1);

    const res = await remove(owner, "shop.example.com");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ deleted: true });
    expect(await getDomainRoute("shop.example.com", { adminUrl })).toBeNull();
    expect(await t.db.select().from(domain)).toEqual([]);
    expect(await actions()).toEqual(["domain.add", "domain.verify", "domain.remove"]);
    expect((await remove(owner, "shop.example.com")).statusCode).toBe(404);
    expect((await add(owner, "shop.example.com")).statusCode).toBe(201);
  }, 60_000);
});

describe("the account list", () => {
  const listAll = (as: Credentials, query: { project?: string } = {}) => t.call(routes.domainsListAll, { as, query });

  it("lists the domains of the projects the caller can see, with project, app, environment and state, and can narrow to one project", async () => {
    const { owner, member } = await seed();
    await add(owner, "shop.example.com");
    await add(owner, "www.example.com");
    const other = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    await t.db.update(server).set({ address: SERVER_IP }).where(eq(server.id, other.app.serverId));
    await add(owner, "blog.example.com", {}, { project: "blog", app: "site" });
    dnsA["www.example.com"] = [SERVER_IP];
    await verify(owner, "www.example.com");

    const all = accountDomainListSchema.parse((await listAll(owner)).json()).items;
    expect(all.map((d) => d.hostname)).toEqual(["blog.example.com", "shop.example.com", "www.example.com"]);
    expect(all.find((d) => d.hostname === "shop.example.com")).toMatchObject({ project: { slug: "shop" }, app: { slug: "web" }, environment: "production", status: "pending", certificate: "pending" });
    expect(all.find((d) => d.hostname === "www.example.com")).toMatchObject({ status: "verified", certificate: "none" }); // IP mode: plain http
    expect(accountDomainListSchema.parse((await listAll(owner, { project: "blog" })).json()).items.map((d) => d.hostname)).toEqual(["blog.example.com"]);

    // A member of one project sees only that project's domains; a stranger sees none; naming a project they cannot reach is not found.
    const viewer = await member("viewer");
    expect(accountDomainListSchema.parse((await listAll(viewer)).json()).items.map((d) => d.project.slug)).toEqual(["shop", "shop"]);
    expect((await listAll(viewer, { project: "blog" })).statusCode).toBe(404);
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect(accountDomainListSchema.parse((await listAll(stranger)).json()).items).toEqual([]);
  });
});

describe("who may", () => {
  it("adding, verifying and removing need a project admin; any member may list; a stranger finds nothing", async () => {
    const { owner, member } = await seed();
    await add(owner, "shop.example.com");
    const dev = await member("developer");
    const viewer = await member("viewer");
    const admin = await member("admin");
    for (const who of [dev, viewer]) {
      expect((await add(who, "x.example.com")).statusCode).toBe(403);
      expect((await verify(who, "shop.example.com")).statusCode).toBe(403);
      expect((await remove(who, "shop.example.com")).statusCode).toBe(403);
    }
    expect((await add(dev, "x.example.com")).json().detail).toMatchObject({ reason: "role_too_low", needs: "admin" });
    expect((await list(viewer)).statusCode).toBe(200);
    expect((await add(admin, "x.example.com")).statusCode).toBe(201);
    const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    expect((await list(stranger)).statusCode).toBe(404);
    expect((await add(stranger, "y.example.com")).statusCode).toBe(404);
  });

  it("a token needs the domains scope, and the scope does not lift a developer to admin", async () => {
    const { owner, member } = await seed();
    const noScope = await t.tokenFor(owner);
    const res = await add(noScope, "shop.example.com");
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "missing_scope", detail: { scope: "domains" } });
    for (const r of [await verify(noScope, "shop.example.com"), await remove(noScope, "shop.example.com")]) expect(r.json().detail).toMatchObject({ scope: "domains" });
    const withScope = await t.tokenFor(owner, { scopes: ["deploy", "domains"] });
    expect((await add(withScope, "shop.example.com")).statusCode).toBe(201);
    const dev = await member("developer");
    const devToken = await t.tokenFor(dev, { scopes: ["deploy", "domains"] });
    expect((await add(devToken, "other.example.com")).statusCode).toBe(403);
    expect((await list(noScope)).statusCode).toBe(200); // reading needs no scope
  });
});

