import { randomBytes } from "node:crypto";
import { request as requestTls } from "node:https";
import { createServer } from "node:net";
import type { PeerCertificate, TLSSocket } from "node:tls";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { domainAddedSchema, domainListSchema } from "@onenomad/schema/entities/domain";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { containerName } from "../src/deploy/names.ts";
import { domain, projectMember, server } from "../src/db/schema.ts";
import { createAsk, deriveAskSecret, registerAskEndpoint } from "../src/domains/ask.ts";
import { syncDomainRoutes } from "../src/domains/routes.ts";
import { byHost } from "../src/domains/wildcard.ts";
import { docker } from "../src/docker/client.ts";
import { ensureImagePulled } from "../src/docker/images.ts";
import { ensureNetwork, removeNetwork } from "../src/docker/networks.ts";
import { ASK_PATH, ensureBaseConfig, listDomainRoutes } from "../src/proxy/caddy.ts";
import { HOUR_MS } from "../src/usage/maths.ts";
import { withTestApp, type Credentials } from "./app.ts";
import { seedDeployable, seedDeployment } from "./deploy-seed.ts";

// Wildcard domains (task 11.4): the API against a real Postgres, and the proxy against a real Caddy with its own test authority (`internal`): two random names under a verified
// wildcard each get a certificate of their own on first visit, an exact domain under it wins, and the ask endpoint (served here by the real one, reached from the container) says
// no to names outside the wildcard and past the rate limit. No DNS and no outside traffic.
const CADDY_IMAGE = "caddy:2.11.2-alpine";
const BASE = "busybox:1.36";
const SERVER_IP = "203.0.113.10";
const t = withTestApp();
const sfx = randomBytes(4).toString("hex");
const net = `nd-test-wild-${sfx}`;
const started: string[] = [];
let adminUrl = "";
let httpsPort = 0;
let httpPort = 0;
let askServer: FastifyInstance;
const key = Buffer.alloc(32, 7);
const secret = deriveAskSecret(key);

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTPS to Caddy's published port with `host` as the server name and the Host header: what answered and the certificate it was answered under. */
const https = (host: string) =>
  new Promise<{ status: number; body: string; location?: string; cert: PeerCertificate }>((resolve, reject) => {
    const req = requestTls({ host: "127.0.0.1", port: httpsPort, servername: host, headers: { host }, rejectUnauthorized: false, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: body.trim(), ...(res.headers.location ? { location: res.headers.location } : {}), cert: (res.socket as TLSSocket).getPeerCertificate() }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("timeout")));
    req.end();
  });

/** The answer of an ask server to `?domain=`. */
const asked = async (base: string, name: string, k = secret) => {
  const res = await fetch(`${base}${ASK_PATH}?key=${k}&domain=${encodeURIComponent(name)}`);
  return { status: res.status, body: await res.text() };
};

async function runContainer(name: string, cmd: string, extra: Record<string, unknown> = {}) {
  const c = await docker().createContainer({ name, Image: extra.image as string ?? BASE, Cmd: ["sh", "-c", cmd], ...extra, HostConfig: { NetworkMode: net, ...((extra.HostConfig as object) ?? {}) } });
  started.push(c.id);
  await c.start();
}

async function listen(app: FastifyInstance): Promise<{ port: number; base: string }> {
  await app.listen({ port: 0, host: "0.0.0.0" });
  const port = (app.server.address() as { port: number }).port;
  return { port, base: `http://127.0.0.1:${port}` };
}

beforeAll(async () => {
  const adminPort = await freePort();
  httpPort = await freePort();
  httpsPort = await freePort();
  adminUrl = `http://127.0.0.1:${adminPort}`;
  try {
    // What Caddy asks: the real endpoint and decision, on the host, over this test's database.
    askServer = Fastify();
    registerAskEndpoint(askServer, { key, db: t.db, clock: () => new Date() });
    const { port: askPort } = await listen(askServer);
    await Promise.all([ensureImagePulled(CADDY_IMAGE), ensureImagePulled(BASE)]);
    await ensureNetwork(net);
    const config = JSON.stringify({ admin: { listen: "0.0.0.0:2019", origins: [`127.0.0.1:${adminPort}`] } });
    await runContainer(`nd-test-wild-caddy-${sfx}`, `echo '${config}' > /c.json && exec caddy run --config /c.json`, {
      image: CADDY_IMAGE, ExposedPorts: { "2019/tcp": {}, "80/tcp": {}, "443/tcp": {} },
      HostConfig: {
        ExtraHosts: ["host.docker.internal:host-gateway"],
        PortBindings: {
          "2019/tcp": [{ HostIp: "127.0.0.1", HostPort: String(adminPort) }],
          "80/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpPort) }],
          "443/tcp": [{ HostIp: "127.0.0.1", HostPort: String(httpsPort) }],
        },
      },
    });
    for (let i = 0; ; i++) {
      if (await fetch(`${adminUrl}/config/`, { headers: { origin: adminUrl } }).then((r) => r.ok).catch(() => false)) break;
      if (i > 100) throw new Error("Caddy did not start");
      await sleep(200);
    }
    await ensureBaseConfig({ adminUrl }, { domain: "apps.test", issuer: "internal", ask: `http://host.docker.internal:${askPort}${ASK_PATH}?key=${secret}` });
    t.deps.config.caddyAdminUrl = adminUrl;
  } catch (e) {
    await cleanup();
    throw e;
  }
}, 120_000);

async function cleanup() {
  await askServer?.close();
  await Promise.allSettled(started.map((id) => docker().getContainer(id).remove({ force: true })));
  await removeNetwork(net).catch(() => undefined);
}
afterAll(cleanup);
beforeEach(() => t.reset());

async function seed() {
  const owner = await t.signedInOwner();
  const s = await seedDeployable(t.db, owner.organisationId, { projectSlug: "shop", appSlug: "web" });
  await t.db.update(server).set({ address: SERVER_IP }).where(eq(server.id, s.app.serverId));
  const row = async (hostname: string, over: Partial<typeof domain.$inferInsert> = {}) => {
    await t.db.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: owner.organisationId, appId: s.app.id, hostname, status: "verified", verifiedAt: new Date(), createdAt: new Date(), ...over });
  };
  return { owner, s, row };
}

const params = { project: "shop", app: "web" };
const add = (as: Credentials, body: Record<string, unknown>, query: { dryRun?: boolean } = {}) => t.call(routes.domainsAdd, { as, params, body: body as never, query });

describe("adding a wildcard through the API", () => {
  it("accepts it, shows the record named *.example.com, and says in a dry run what it needs", async () => {
    const { owner } = await seed();
    const dry = await add(owner, { hostname: "*.Example.com" }, { dryRun: true });
    expect(JSON.stringify(dry.json())).toMatch(/needs a wildcard DNS record/);
    expect(await t.db.select().from(domain)).toEqual([]);
    const res = await add(owner, { hostname: "*.Example.com" });
    expect(res.statusCode, res.body).toBe(201);
    const d = domainAddedSchema.parse(res.json());
    expect(d).toMatchObject({ hostname: "*.example.com", status: "pending", record: { type: "A", name: "*.example.com", value: SERVER_IP }, companion: null });
    expect(domainListSchema.parse((await t.call(routes.domainsList, { as: owner, params })).json()).items.map((i) => i.hostname)).toEqual(["*.example.com"]);
  });

  it("has no www pair, cannot be a redirect target, and can redirect", async () => {
    const { owner } = await seed();
    const pair = await add(owner, { hostname: "*.example.com", pair: "apex-to-www" });
    expect(pair.statusCode).toBe(400);
    expect(pair.body).toMatch(/no www pair/);
    expect((await add(owner, { hostname: "*.example.com" })).statusCode).toBe(201);
    const target = await add(owner, { hostname: "old.example.org", redirectTo: "*.example.com" });
    expect(target.statusCode).toBe(400);
    expect(target.body).toMatch(/wildcard/);
    expect((await add(owner, { hostname: "example.org" })).statusCode).toBe(201);
    const from = await add(owner, { hostname: "*.example.org", redirectTo: "example.org" });
    expect(from.statusCode, from.body).toBe(201);
    expect(domainAddedSchema.parse(from.json()).redirect).toEqual({ to: "example.org", status: 308 });
  });

  it("an exact name under a wildcard is its own domain", async () => {
    const { owner } = await seed();
    expect((await add(owner, { hostname: "*.example.com" })).statusCode).toBe(201);
    expect((await add(owner, { hostname: "shop.example.com" })).statusCode).toBe(201);
    expect((await add(owner, { hostname: "*.example.com" })).statusCode).toBe(409);
  });

  it("a name under another project's wildcard is taken: only that project and the owner add it", async () => {
    const { owner, s, row } = await seed();
    await row("*.example.com");
    const blog = await seedDeployable(t.db, owner.organisationId, { projectSlug: "blog", appSlug: "site" });
    const admin = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: blog.project.id, userId: admin.userId, role: "admin" });
    const toBlog = (as: Credentials, body: Record<string, unknown>) => t.call(routes.domainsAdd, { as, params: { project: "blog", app: "site" }, body: body as never });
    for (const body of [{ hostname: "login.example.com" }, { hostname: "example.com", pair: "apex-to-www" }]) {
      const res = await toBlog(admin, body);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().detail).toMatchObject({ reason: "domain_taken" });
    }
    expect((await toBlog(await t.tokenFor(owner, { scopes: ["domains"], projectIds: [blog.project.id] }), { hostname: "login.example.com" })).statusCode).toBe(409);
    expect((await toBlog(admin, { hostname: "login.example.org" })).statusCode).toBe(201); // no wildcard over it
    expect((await toBlog(owner, { hostname: "login.example.com" })).statusCode).toBe(201);
    // The wildcard's own project adds names under it, whoever its admin is.
    await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: admin.userId, role: "admin" });
    expect((await add(admin, { hostname: "shop.example.com" })).statusCode).toBe(201);
  });
});

describe("a name under a wildcard is that domain's app", () => {
  it("looks up the name's own entry first, then its wildcard's", () => {
    const m = new Map([["*.example.com", "wild"], ["shop.example.com", "exact"]]);
    expect(byHost(m, "shop.example.com")).toBe("exact");
    expect(byHost(m, "other.example.com")).toBe("wild");
    expect(byHost(m, "a.b.example.com")).toBeUndefined();
    expect(byHost(m, "example.com")).toBeUndefined();
  });
});

describe("the ask decision", () => {
  it("says yes only for a name one label below a verified wildcard, and no past the limit", async () => {
    const { row } = await seed();
    await row("*.shop.test");
    await row("*.pending.test", { status: "pending", verifiedAt: null });
    let now = new Date("2026-12-05T10:00:00.000Z");
    const ask = createAsk({ db: t.db, clock: () => now, windows: [{ max: 2, ms: HOUR_MS }] });
    expect(await ask("one.shop.test")).toEqual({ ok: true });
    expect(await ask("shop.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("a.b.shop.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("one.other.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("one.pending.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("bad_name.shop.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("*.shop.test")).toEqual({ ok: false, reason: "outside" });
    expect(await ask("two.shop.test")).toEqual({ ok: true });
    expect(await ask("three.shop.test")).toEqual({ ok: false, reason: "limit" }); // refusals above counted for nothing
    now = new Date(now.getTime() + HOUR_MS + 1);
    expect(await ask("three.shop.test")).toEqual({ ok: true });
  });

  it("the endpoint answers 200 or 403 to the secret's holder and does not exist for anyone else", async () => {
    const { row } = await seed();
    await row("*.shop.test");
    const app = Fastify();
    registerAskEndpoint(app, { key, db: t.db, clock: () => new Date(), ask: createAsk({ db: t.db, clock: () => new Date(), windows: [{ max: 1, ms: HOUR_MS }] }) });
    const { base } = await listen(app);
    try {
      expect(await asked(base, "one.shop.test")).toEqual({ status: 200, body: "yes" });
      expect(await asked(base, "two.shop.test")).toEqual({ status: 403, body: "limit" });
      expect(await asked(base, "one.elsewhere.test")).toEqual({ status: 403, body: "outside" });
      expect((await asked(base, "one.shop.test", "wrong")).status).toBe(404);
      expect((await fetch(`${base}${ASK_PATH}?domain=one.shop.test`)).status).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe("a real Caddy serving a wildcard", () => {
  it("gives two random names a certificate each on first visit and serves the app, lets an exact domain win, and refuses names outside the wildcard", async () => {
    const { owner, s, row } = await seed();
    const dep = await seedDeployment(t.db, s, owner.userId, { status: "live", image: "x" });
    await runContainer(containerName(dep.id), "mkdir /www && echo LIVE > /www/index.html && exec httpd -f -p 3000 -h /www");
    // The exact domain is added after the wildcard's route exists (the order that would lose without care); it redirects, so what answers tells which route won.
    await row("*.shop.test");
    await row("main.example.org");
    await syncDomainRoutes(t.db, { adminUrl });
    await row("exact.shop.test", { redirectTo: "main.example.org", redirectStatus: 308 });
    await syncDomainRoutes(t.db, { adminUrl });
    expect((await listDomainRoutes({ adminUrl })).map((r) => r.hostname)).toEqual(expect.arrayContaining(["*.shop.test", "exact.shop.test", "main.example.org"]));

    const one = `${randomBytes(4).toString("hex")}.shop.test`;
    const two = `${randomBytes(4).toString("hex")}.shop.test`;
    const first = await https(one);
    expect(first).toMatchObject({ status: 200, body: "LIVE" });
    expect(first.cert.subjectaltname).toBe(`DNS:${one}`);
    const second = await https(two);
    expect(second).toMatchObject({ status: 200, body: "LIVE" });
    expect(second.cert.subjectaltname).toBe(`DNS:${two}`);
    expect(second.cert.fingerprint256).not.toBe(first.cert.fingerprint256);

    const exact = await https("exact.shop.test");
    expect(exact).toMatchObject({ status: 308, location: "https://main.example.org/" });

    // Not under the wildcard: no certificate is made, so there is no handshake.
    await expect(https(`${randomBytes(4).toString("hex")}.other.test`)).rejects.toThrow();
    await expect(https(`a.${one}`)).rejects.toThrow();
    await expect(https("shop.test")).rejects.toThrow();
  }, 90_000);
});
