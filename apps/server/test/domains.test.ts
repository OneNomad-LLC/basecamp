import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { createServer } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { accountDomainListSchema, domainAddedSchema, domainListSchema, domainSchema, domainVerifiedSchema } from "@onenomad/schema/entities/domain";
import type { ProjectRole } from "@onenomad/schema/entities/project-role";
import { dryRunPlanSchema } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { auditEvent, deployment, domain, environment, project, projectMember, server } from "../src/db/schema.ts";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { syncDomainRoutes } from "../src/domains/routes.ts";
import { loadHostPolicies } from "../src/gate/protection.ts";
import { removePreviewEnvironment } from "../src/projects/previews.ts";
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

  it("refuses a malformed wildcard, an IP address, the platform's own names (and a wildcard that would cover them) and a server with no IPv4 address", async () => {
    const { owner, s } = await seed();
    t.deps.config.appsDomain = "apps.example.net";
    const issues = async (name: string) => {
      const res = await add(owner, name);
      expect(res.statusCode, `${name}: ${res.body}`).toBe(400);
      return JSON.stringify(res.json());
    };
    expect(await issues("*")).toMatch(/wildcard/i);
    expect(await issues("*.net")).toMatch(/two parts/);
    expect(await issues("*.example.net")).toMatch(/platform itself/); // covers apps.example.net
    expect(await issues("*.apps.example.net")).toMatch(/platform itself/);
    expect(await issues("*.sslip.io")).toMatch(/automatic addresses/);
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

// Redirect domains and the www pair (task 11.1).
describe("redirect domains", () => {
  type Redirect = { to: string; status: number } | null;
  const addBody = (as: Credentials, body: Record<string, unknown>, query: { dryRun?: boolean } = {}, p = params) => t.call(routes.domainsAdd, { as, params: p, body: body as never, query });
  const update = (as: Credentials, name: string, body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.domainsUpdate, { as, params: { ...params, domain: name }, body: body as never, query });
  const problem = (res: { statusCode: number; json: () => { detail?: unknown } }) => JSON.stringify(res.json());
  const getPath = (host: string, path: string) =>
    new Promise<{ status: number; location: string | undefined; body: string }>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: httpPort, path, headers: { host }, agent: false }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: body.trim() }));
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("timeout")));
      req.end();
    });
  const redirectOf = async (as: Credentials, name: string): Promise<Redirect> => domainListSchema.parse((await list(as)).json()).items.find((d) => d.hostname === name)!.redirect;

  it("a domain that redirects answers 308 with the path and query kept, from Caddy, while the apex serves the app", async () => {
    const { owner, s } = await seed();
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await runContainer(containerName(dep.id), "mkdir /www && echo LIVE > /www/index.html && exec httpd -f -p 3000 -h /www");
    expect((await add(owner, "example.com")).statusCode).toBe(201);
    const www = await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com" });
    expect(www.statusCode, www.body).toBe(201);
    expect(domainSchema.parse(www.json())).toMatchObject({ hostname: "www.example.com", redirect: { to: "example.com", status: 308 } });
    for (const name of ["example.com", "www.example.com"]) dnsA[name] = [SERVER_IP];
    await verify(owner, "example.com");
    await verify(owner, "www.example.com");
    await sleep(500);
    expect(await getDomainRoute("www.example.com", { adminUrl })).toMatchObject({ redirect: { to: "example.com", status: 308 } });
    expect(await getPath("www.example.com", "/docs/a?x=1&y=2")).toMatchObject({ status: 308, location: "http://example.com/docs/a?x=1&y=2" });
    expect(await getPath("example.com", "/")).toMatchObject({ status: 200, body: "LIVE" });
  }, 60_000);

  it("takes the status given, and a redirect domain needs no live version of the app", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    const res = await addBody(owner, { hostname: "old.example.com", redirectTo: "example.com", redirectStatus: 301 });
    expect(domainSchema.parse(res.json()).redirect).toEqual({ to: "example.com", status: 301 });
    dnsA["old.example.com"] = [SERVER_IP];
    await verify(owner, "old.example.com");
    expect(await getPath("old.example.com", "/p")).toMatchObject({ status: 301, location: "http://example.com/p" });
  });

  it("refuses a target that is another app's, itself, a redirecting domain or unknown, and a status with no redirect", async () => {
    const { owner } = await seed();
    await t.call(routes.appsCreate, { as: owner, params: { project: "shop" }, body: { name: "Second" } as never });
    await add(owner, "other.example.com", {}, { project: "shop", app: "second" });
    await add(owner, "example.com");
    await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com" });
    const refused = async (body: Record<string, unknown>) => { const r = await addBody(owner, body); expect(r.statusCode, r.body).toBe(400); return problem(r); };
    expect(await refused({ hostname: "a.example.com", redirectTo: "other.example.com" })).toMatch(/not a domain of this app/);
    expect(await refused({ hostname: "a.example.com", redirectTo: "nothing.example.com" })).toMatch(/not a domain of this app/);
    expect(await refused({ hostname: "a.example.com", redirectTo: "a.example.com" })).toMatch(/not a domain of this app|itself/);
    expect(await refused({ hostname: "a.example.com", redirectTo: "www.example.com" })).toMatch(/redirects to example\.com itself/);
    expect(await refused({ hostname: "a.example.com", redirectStatus: 301 })).toMatch(/status is for a redirect/);
    expect((await t.db.select().from(domain)).map((d) => d.hostname).sort()).toEqual(["example.com", "other.example.com", "www.example.com"]);
  });

  it("adds an apex and its www in one call, one redirecting to the other, the user's choice", async () => {
    const { owner } = await seed();
    const toWww = await addBody(owner, { hostname: "example.com", pair: "apex-to-www" });
    expect(toWww.statusCode, toWww.body).toBe(201);
    const added = domainAddedSchema.parse(toWww.json());
    expect(added).toMatchObject({ hostname: "example.com", redirect: { to: "www.example.com", status: 308 }, companion: { hostname: "www.example.com", redirect: null } });
    expect(added.companion!.record).toEqual({ type: "A", name: "www.example.com", value: SERVER_IP });

    const toApex = domainAddedSchema.parse((await addBody(owner, { hostname: "www.example.org", pair: "www-to-apex", redirectStatus: 307 })).json());
    expect(toApex).toMatchObject({ hostname: "www.example.org", redirect: { to: "example.org", status: 307 }, companion: { hostname: "example.org", redirect: null } });
    const both = domainAddedSchema.parse((await addBody(owner, { hostname: "example.net", pair: "both" })).json());
    expect(both).toMatchObject({ redirect: null, companion: { hostname: "www.example.net", redirect: null } });
    expect(await actions()).toEqual(Array(6).fill("domain.add"));
    expect((await t.db.select().from(domain))).toHaveLength(6);
  });

  it("refuses a pair for a name that has no other half, with redirectTo, or when the other half exists", async () => {
    const { owner } = await seed();
    const refused = async (body: Record<string, unknown>) => { const r = await addBody(owner, body); expect(r.statusCode, r.body).toBe(400); return problem(r); };
    expect(await refused({ hostname: "shop.example.com", pair: "both" })).toMatch(/apex .* and its www/);
    expect(await refused({ hostname: "example.com", pair: "both", redirectTo: "www.example.com" })).toMatch(/leave redirectTo out/);
    await add(owner, "www.example.com");
    expect(await refused({ hostname: "example.com", pair: "apex-to-www" })).toMatch(/www\.example\.com is already added/);
    // The other half is another app's: a conflict that tells nothing more, and nothing was added.
    await t.call(routes.appsCreate, { as: owner, params: { project: "shop" }, body: { name: "Second" } as never });
    await add(owner, "example.org", {}, { project: "shop", app: "second" });
    const taken = await addBody(owner, { hostname: "www.example.org", pair: "both" });
    expect(taken.statusCode).toBe(409);
    expect((await t.db.select().from(domain)).map((d) => d.hostname).sort()).toEqual(["example.org", "www.example.com"]);
  });

  it("a dry run of a pair lists both and writes nothing", async () => {
    const { owner } = await seed();
    const res = await addBody(owner, { hostname: "example.com", pair: "apex-to-www" }, { dryRun: true });
    const plan = dryRunPlanSchema.parse(res.json());
    expect(plan.wouldDo.map((w) => w.target)).toEqual(["shop/web example.com", "shop/web www.example.com"]);
    expect(plan.wouldDo[0]!.detail).toMatchObject({ redirect: "308 to www.example.com" });
    expect(await t.db.select().from(domain)).toEqual([]);
  });

  it("update changes a domain's redirect, its status and back, repoints the route, and audits it", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    await add(owner, "other.example.com");
    await add(owner, "www.example.com");
    for (const name of ["example.com", "other.example.com", "www.example.com"]) { dnsA[name] = [SERVER_IP]; await verify(owner, name); }
    const to = await update(owner, "www.example.com", { redirectTo: "example.com" });
    expect(to.statusCode, to.body).toBe(200);
    expect(domainSchema.parse(to.json()).redirect).toEqual({ to: "example.com", status: 308 });
    expect(await getDomainRoute("www.example.com", { adminUrl })).toMatchObject({ redirect: { to: "example.com", status: 308 } });
    expect(await getPath("www.example.com", "/a?b=1")).toMatchObject({ status: 308, location: "http://example.com/a?b=1" });
    // Only the status; then another target; then back to serving.
    expect(domainSchema.parse((await update(owner, "www.example.com", { redirectStatus: 301 })).json()).redirect).toEqual({ to: "example.com", status: 301 });
    expect(domainSchema.parse((await update(owner, "www.example.com", { redirectTo: "other.example.com" })).json()).redirect).toEqual({ to: "other.example.com", status: 301 });
    expect((await getPath("www.example.com", "/")).location).toBe("http://other.example.com/");
    expect(domainSchema.parse((await update(owner, "www.example.com", { redirectTo: null })).json()).redirect).toBeNull();
    expect(await redirectOf(owner, "www.example.com")).toBeNull();
    // Nothing is live, so a serving domain has no route.
    expect(await getDomainRoute("www.example.com", { adminUrl })).toBeNull();
    expect((await actions()).filter((a) => a === "domain.update")).toHaveLength(4);
  }, 60_000);

  it("update refuses what add refuses, a domain others redirect to becoming a redirect, an empty change and a status without a redirect", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com" });
    await add(owner, "docs.example.com");
    const refused = async (name: string, body: Record<string, unknown>) => { const r = await update(owner, name, body); expect(r.statusCode, r.body).toBe(400); return problem(r); };
    expect(await refused("example.com", { redirectTo: "docs.example.com" })).toMatch(/www\.example\.com redirects to example\.com/);
    expect(await refused("docs.example.com", { redirectTo: "www.example.com" })).toMatch(/redirects to example\.com itself/);
    expect(await refused("docs.example.com", { redirectTo: "docs.example.com" })).toMatch(/itself/);
    expect(await refused("docs.example.com", { redirectTo: "nothing.example.com" })).toMatch(/not a domain of this app/);
    expect(await refused("docs.example.com", {})).toMatch(/Say what to change/);
    expect(await refused("docs.example.com", { redirectStatus: 301 })).toMatch(/status is for a redirect/);
    expect((await update(owner, "nothing.example.com", { redirectTo: null })).statusCode).toBe(404);
    const plan = await update(owner, "docs.example.com", { redirectTo: "example.com" }, { dryRun: true });
    expect(dryRunPlanSchema.parse(plan.json()).wouldDo[0]).toMatchObject({ action: "update domain", detail: { redirect: "308 to example.com" } });
    expect(await redirectOf(owner, "docs.example.com")).toBeNull();
  });

  it("removing a domain others redirect to is refused with their names, also as a dry run, until they go", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com" });
    await addBody(owner, { hostname: "old.example.com", redirectTo: "example.com" });
    for (const dryRun of [false, true]) {
      const res = await remove(owner, "example.com", { dryRun });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().detail).toMatchObject({ reason: "domain_redirect_target", redirectedFrom: ["old.example.com", "www.example.com"] });
      expect(res.json().message).toMatch(/old\.example\.com, www\.example\.com redirect to example\.com/);
    }
    expect((await remove(owner, "www.example.com")).statusCode).toBe(200);
    expect((await remove(owner, "example.com")).statusCode).toBe(409);
    expect((await remove(owner, "old.example.com")).statusCode).toBe(200);
    expect((await remove(owner, "example.com")).statusCode).toBe(200);
  });

  it("the lists show the redirect: the app's and the account's", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com", redirectStatus: 302 });
    const mine = domainListSchema.parse((await list(owner)).json()).items;
    expect(mine.map((d) => [d.hostname, d.redirect])).toEqual([["example.com", null], ["www.example.com", { to: "example.com", status: 302 }]]);
    const all = accountDomainListSchema.parse((await t.call(routes.domainsListAll, { as: owner, query: {} })).json()).items;
    expect(all.map((d) => d.redirect)).toEqual([null, { to: "example.com", status: 302 }]);
  });

  it("changing a redirect needs a project admin", async () => {
    const { owner, member } = await seed();
    await add(owner, "example.com");
    await add(owner, "www.example.com");
    expect((await update(await member("developer"), "www.example.com", { redirectTo: "example.com" })).statusCode).toBe(403);
    expect((await update(await member("admin"), "www.example.com", { redirectTo: "example.com" })).statusCode).toBe(200);
  });
});

// Domains for a git branch (task 11.2).
describe("domains for a git branch", () => {
  const addBody = (as: Credentials, body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.domainsAdd, { as, params, body: body as never, query });
  const update = (as: Credentials, name: string, body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.domainsUpdate, { as, params: { ...params, domain: name }, body: body as never, query });
  const problem = (res: { json: () => unknown }) => JSON.stringify(res.json());
  const branchOf = async (as: Credentials, name: string) => domainListSchema.parse((await list(as)).json()).items.find((d) => d.hostname === name)!.branch;
  const previewEnv = async (s: Awaited<ReturnType<typeof seed>>["s"], branch: string) =>
    (await t.db.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: s.app.organisationId, appId: s.app.id, kind: "preview", branch }).returning())[0]!;
  const sync = () => syncDomainRoutes(t.db, { adminUrl });
  const serves = async (host: string, body: string) => {
    for (let i = 0; i < 25; i++) { if ((await get(host).catch(() => null))?.body === body) return; await sleep(200); }
    expect(await get(host)).toMatchObject({ body });
  };
  const web = (id: string, word: string) => runContainer(containerName(id), `mkdir /www && echo ${word} > /www/index.html && exec httpd -f -p 3000 -h /www`);

  it("serves the branch's live version, moves with the branch's next deploy, and has no route while the branch has nothing live", async () => {
    const { owner, s } = await seed();
    const prod = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await web(prod.id, "PROD");
    const env = await previewEnv(s, "develop");
    const v1 = await seedDeployment(t.db, { ...s, env }, owner.userId, { status: "live", image: "x", index: 1 });
    await web(v1.id, "V1");

    expect((await add(owner, "example.com")).statusCode).toBe(201);
    const res = await addBody(owner, { hostname: "beta.example.com", branch: "develop" });
    expect(res.statusCode, res.body).toBe(201);
    expect(domainSchema.parse(res.json())).toMatchObject({ hostname: "beta.example.com", branch: "develop", redirect: null });
    for (const name of ["example.com", "beta.example.com"]) { dnsA[name] = [SERVER_IP]; await verify(owner, name); }
    await serves("example.com", "PROD");
    await serves("beta.example.com", "V1");
    expect(await getDomainRoute("beta.example.com", { adminUrl })).toMatchObject({ deploymentId: v1.id });

    // The branch deploys again: the next deploy's sync (the deploy job runs it after every switch) moves the domain, and production's stays.
    await t.db.update(deployment).set({ status: "superseded" }).where(eq(deployment.id, v1.id));
    const v2 = await seedDeployment(t.db, { ...s, env }, owner.userId, { status: "live", image: "x", index: 2 });
    await web(v2.id, "V2");
    await sync();
    await serves("beta.example.com", "V2");
    expect(await get("example.com")).toEqual({ status: 200, body: "PROD" });

    // Removing the branch's preview leaves the domain with no route; production is untouched.
    await removePreviewEnvironment({ db: t.db, config: t.deps.config }, s.app, env);
    expect(await getDomainRoute("beta.example.com", { adminUrl })).toBeNull();
    expect(await get("beta.example.com")).not.toMatchObject({ body: "V2" });
    expect(await get("example.com")).toEqual({ status: 200, body: "PROD" });
  }, 90_000);

  it("a branch with nothing live has no route, and gets one when the branch goes live", async () => {
    const { owner, s } = await seed();
    const env = await previewEnv(s, "develop");
    await addBody(owner, { hostname: "beta.example.com", branch: "develop" });
    dnsA["beta.example.com"] = [SERVER_IP];
    await verify(owner, "beta.example.com");
    expect(await getDomainRoute("beta.example.com", { adminUrl })).toBeNull();
    // Production being live does not answer for it.
    const prod = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await web(prod.id, "PROD");
    await sync();
    expect(await getDomainRoute("beta.example.com", { adminUrl })).toBeNull();
    const dep = await seedDeployment(t.db, { ...s, env }, owner.userId, { status: "live", image: "x", index: 1 });
    await web(dep.id, "BETA");
    await sync();
    await serves("beta.example.com", "BETA");
  }, 60_000);

  it("is chosen when adding and by update, shown by the lists, audited, and production again with null", async () => {
    const { owner } = await seed();
    expect(domainSchema.parse((await add(owner, "shop.example.com")).json()).branch).toBeNull();
    const up = await update(owner, "shop.example.com", { branch: "feat/x" });
    expect(up.statusCode, up.body).toBe(200);
    expect(domainSchema.parse(up.json()).branch).toBe("feat/x");
    expect(await branchOf(owner, "shop.example.com")).toBe("feat/x");
    const all = accountDomainListSchema.parse((await t.call(routes.domainsListAll, { as: owner, query: {} })).json()).items;
    expect(all[0]).toMatchObject({ hostname: "shop.example.com", environment: "preview", branch: "feat/x" });
    const plan = dryRunPlanSchema.parse((await update(owner, "shop.example.com", { branch: null }, { dryRun: true })).json());
    expect(plan.wouldDo[0]).toMatchObject({ detail: { environment: "production" } });
    expect(await branchOf(owner, "shop.example.com")).toBe("feat/x"); // a dry run writes nothing
    await update(owner, "shop.example.com", { branch: null });
    expect(await branchOf(owner, "shop.example.com")).toBeNull();
    expect((await update(owner, "shop.example.com", { branch: "" })).statusCode).toBe(400);
    expect(await actions()).toEqual(["domain.add", "domain.update", "domain.update"]);
    const audit = await t.db.select({ detail: auditEvent.detail }).from(auditEvent).where(eq(auditEvent.action, "domain.update"));
    expect(audit.map((a) => (a.detail as { branch: string | null }).branch).sort()).toEqual(["feat/x", null]);
  });

  it("gives both halves of a pair the branch, and a redirect takes its target's environment unless it says another", async () => {
    const { owner } = await seed();
    const pair = domainAddedSchema.parse((await addBody(owner, { hostname: "example.com", pair: "apex-to-www", branch: "develop" })).json());
    expect([pair.branch, pair.companion?.branch]).toEqual(["develop", "develop"]);
    await add(owner, "other.example.com");
    const inherited = await addBody(owner, { hostname: "old.example.com", redirectTo: "www.example.com" });
    expect(domainSchema.parse(inherited.json())).toMatchObject({ branch: "develop", redirect: { to: "www.example.com" } });
    const apart = await addBody(owner, { hostname: "gone.example.com", redirectTo: "www.example.com", branch: null });
    expect(apart.statusCode, apart.body).toBe(400);
    expect(problem(apart)).toMatch(/the develop preview and gone\.example\.com for production/);
  });

  it("keeps a redirect and its target in one environment, both ways", async () => {
    const { owner } = await seed();
    await add(owner, "example.com");
    await addBody(owner, { hostname: "www.example.com", redirectTo: "example.com" });
    await addBody(owner, { hostname: "beta.example.com", branch: "develop" });
    // The target cannot leave the redirect behind; a redirect cannot point across environments; moving both works.
    const moved = await update(owner, "example.com", { branch: "develop" });
    expect(moved.statusCode, moved.body).toBe(400);
    expect(problem(moved)).toMatch(/www\.example\.com redirects to example\.com, and a redirect stays inside one environment/);
    const across = await update(owner, "www.example.com", { redirectTo: "beta.example.com", branch: null });
    expect(across.statusCode, across.body).toBe(400);
    expect(problem(across)).toMatch(/for the develop preview|the develop preview and www\.example\.com for production/);
    expect((await update(owner, "www.example.com", { branch: "develop" })).statusCode).toBe(400); // still redirects to a production domain
    expect((await update(owner, "www.example.com", { redirectTo: "beta.example.com" })).statusCode).toBe(200); // takes the target's environment
    expect(await branchOf(owner, "www.example.com")).toBe("develop");
    expect((await update(owner, "example.com", { branch: "feat" })).statusCode).toBe(200); // nobody redirects here now
  });

  it("a branch domain is a preview address to protection: changing it refreshes the gate's policy", async () => {
    const { owner, s } = await seed();
    await t.db.update(project).set({ protectionMode: "previews" }).where(eq(project.id, s.project.id));
    await add(owner, "shop.example.com");
    dnsA["shop.example.com"] = [SERVER_IP];
    await verify(owner, "shop.example.com");
    expect((await loadHostPolicies(t.db)).has("shop.example.com")).toBe(false);
    await update(owner, "shop.example.com", { branch: "develop" });
    expect((await loadHostPolicies(t.db)).get("shop.example.com")?.scope).toBe("preview");
  });

  it("changing a domain's branch needs a project admin", async () => {
    const { owner, member } = await seed();
    await add(owner, "shop.example.com");
    expect((await update(await member("developer"), "shop.example.com", { branch: "develop" })).statusCode).toBe(403);
    expect((await update(await member("admin"), "shop.example.com", { branch: "develop" })).statusCode).toBe(200);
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

