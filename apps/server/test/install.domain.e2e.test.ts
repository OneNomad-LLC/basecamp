import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "./slow.ts";
import { docker, newStack, publicHost, sleep, until, viaHttps, viaPort, type SecureAnswer, type Stack } from "./stack.ts";

// Domain mode on a real installed stack (task 1.49): install.sh --public-url https://<domain> on a throwaway stack, with Caddy's
// own certificate authority (CAMP_TLS_ISSUER=internal), because a test has no public DNS and must not ask a real authority for
// anything. The domain is made up and never resolves: every request goes to Caddy's published ports on this machine, with the
// name as the server name and the Host header. The certificate IS verified, for real: against the root of Caddy's authority,
// read from the Caddy container, and for the name asked for.
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run apps/server/test/install.domain.e2e.test.ts
// Two stacks, one after the other:
//   1. a fresh domain install: HTTPS, the redirect, owner setup, a deploy, a failed deploy, a rollback, restarts;
//   2. an install by IP address, set up and with an app live, then run again with a domain.
// What this does not exercise (a public authority, real DNS, real ports): see docs/agents/INSTALL.md section 3.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tmp = mkdtempSync(join(tmpdir(), "nd-domain-e2e-"));
const email = "owner@example.test";
const password = "correct horse battery staple";

type Json = Record<string, unknown>;
const jsonOf = (a: { body: string }): Json => { try { return JSON.parse(a.body) as Json; } catch { return {}; } };
const sqlIn = (s: Stack, q: string) => docker(["exec", s.names.postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();

const listens = (text: string) => `FROM busybox:1.36\nRUN mkdir /www && echo "${text}" > /www/index.html\nCMD ["sh", "-c", "exec httpd -f -p $PORT -h /www"]\n`;
const crashes = `FROM busybox:1.36\nCMD ["sh", "-c", "echo crashing on purpose; exit 3"]\n`;

async function archive(dockerfile: string): Promise<Buffer> {
  const dir = mkdtempSync(join(tmp, "src-"));
  writeFileSync(join(dir, "Dockerfile"), dockerfile);
  const file = join(tmp, `${randomBytes(4).toString("hex")}.tgz`);
  await create({ gzip: true, cwd: dir, portable: true, file }, ["Dockerfile"]);
  return readFileSync(file);
}

/** One installed stack as a visitor reaches it: plain HTTP or HTTPS, by name, through Caddy's published ports. */
class Site {
  stack: Stack;
  scheme: "http" | "https" = "http";
  host: string;
  ca = "";
  cookie = "";
  appId = "";
  constructor(stack: Stack, host: string) { this.stack = stack; this.host = host; }
  get origin() { return `${this.scheme}://${this.host}`; }
  /** The root of Caddy's own authority: public by design (a browser is asked to trust it), read from the container. */
  loadCa() { this.ca = docker(["exec", this.stack.names.caddy, "cat", "/data/caddy/pki/authorities/local/root.crt"]).stdout; expect(this.ca).toContain("BEGIN CERTIFICATE"); }
  /** A request to `host` (the dashboard by default). A connection that Docker Desktop's port forwarding drops is tried again; an answer never is. */
  async visit(path: string, o: { host?: string; method?: string; headers?: Record<string, string>; body?: Buffer | string; scheme?: "http" | "https" } = {}): Promise<SecureAnswer> {
    const scheme = o.scheme ?? this.scheme;
    let a: SecureAnswer = { body: "" };
    for (let i = 0; i < 4; i++) {
      const host = o.host ?? this.host;
      const opts = { ...(o.method ? { method: o.method } : {}), headers: { origin: this.origin, ...(this.cookie ? { cookie: this.cookie } : {}), ...o.headers }, ...(o.body ? { body: o.body } : {}) };
      a = scheme === "https" ? await viaHttps(this.stack.httpsPort, host, path, this.ca, opts) : await viaPort(this.stack.httpPort, host, path, opts);
      if (!a.error || !["ECONNRESET", "ECONNREFUSED", "EPIPE"].includes(a.error)) return a;
      await sleep(500);
    }
    return a;
  }
  api(method: string, path: string, body?: unknown, o: { origin?: string } = {}) {
    return this.visit(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "content-type": "application/json", ...(o.origin ? { origin: o.origin } : {}) } });
  }
  async setUpOwner(setupUrl: string): Promise<SecureAnswer> {
    const res = await this.api("POST", "/v1/auth/setup", { setupToken: setupUrl.split("#token=")[1], email, password });
    expect(res.status, res.body).toBe(201);
    this.cookie = (res.headers?.["set-cookie"] as unknown as string[]).map((c) => c.split(";")[0]).join("; ");
    return res;
  }
  /** Upload a one-file source and deploy it; returns the deployment once it has ended. */
  async deploy(dockerfile: string): Promise<Json> {
    const boundary = `----nd${randomBytes(6).toString("hex")}`;
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tgz"\r\nContent-Type: application/gzip\r\n\r\n`;
    const body = Buffer.concat([Buffer.from(head), await archive(dockerfile), Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const up = await this.visit("/v1/projects/demo/apps/web/uploads", { method: "POST", body, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } });
    expect(up.status, up.body).toBe(201);
    const created = await this.api("POST", "/v1/projects/demo/apps/web/deployments", { uploadId: jsonOf(up).id });
    expect(created.status, created.body).toBe(202);
    const id = jsonOf(created).id as string;
    let last: Json = {};
    await until(`deployment ${id} to end`, 400, async () => {
      last = jsonOf(await this.visit(`/v1/deployments/${id}`));
      return ["live", "failed", "cancelled", "superseded"].includes(last.status as string);
    });
    return last;
  }
  async createApp() {
    expect((await this.api("POST", "/v1/projects", { name: "Demo" })).status).toBe(201);
    const a = await this.api("POST", "/v1/projects/demo/apps", { name: "Web" });
    expect(a.status, a.body).toBe(201);
    this.appId = jsonOf(a).id as string;
  }
  cleanup() {
    if (this.appId) {
      const owned = ["--filter", `label=dev.nomad-deploy.app=${this.appId}`];
      const containers = docker(["ps", "-aq", ...owned]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
      const images = docker(["images", "-q", ...owned]).stdout.split(/\s+/).filter(Boolean);
      // --no-prune: a plain rmi also deletes untagged parent layers, which a build elsewhere on this daemon may be using.
      if (images.length) docker(["rmi", "--no-prune", "-f", ...images]);
      docker(["volume", "rm", `nomad-buildcache-${this.appId}`]);
    }
    this.stack.removeStack();
  }
}

afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

const domainFlags = (domain: string) => ["--public-url", `https://${domain}`, "--server-ip", publicHost];
const internalCa = { CAMP_TLS_ISSUER: "internal" };

slowDescribe("install.sh in domain mode (fresh install, Caddy's own certificate authority)", () => {
  const stack = newStack(root, false);
  const domain = `${stack.id}.example.test`;
  const appHost = `web-demo.${domain}`;
  const site = new Site(stack, domain);
  let setupUrl = "";
  let firstSerial = "";
  let firstDeployment: Json = {};

  beforeAll(() => stack.prepare(), 300_000);
  afterAll(() => site.cleanup(), 120_000);

  it("installs without a DNS check (it says so), prints an https setup link and reports the mode", () => {
    const r = stack.install(domainFlags(domain), internalCa);
    expect(r.code, r.stderr.slice(-2500)).toBe(0);
    expect(r.json).toMatchObject({
      ok: true, publicUrl: `https://${domain}`, mode: "domain", appsAddress: `https://<app>-<project>[-<hash>].${domain}`,
      serverIp: publicHost, tlsIssuer: "internal", dnsCheck: "skipped", setupComplete: false,
    });
    expect(r.stderr).toContain("DNS check skipped");
    expect(r.stderr).toContain(`certificate for ${domain} in place`);
    expect(r.json.setupUrl).toMatch(new RegExp(`^https://${domain.replaceAll(".", "\\.")}/setup#token=`));
    setupUrl = r.json.setupUrl as string;
    site.scheme = "https";
    site.loadCa();
  }, 900_000);

  it("answers the dashboard over HTTPS with a certificate for the domain, from Caddy's authority, and sends a modest HSTS", async () => {
    const a = await site.visit("/v1/health");
    expect(a.error).toBeUndefined();
    expect(a.status).toBe(200);
    expect(jsonOf(a)).toMatchObject({ status: "ok", checks: { database: "ok", proxy: "ok" } });
    expect(a.cert?.names).toContain(`DNS:${domain}`);
    expect(a.cert?.issuer).toMatch(/Caddy Local Authority/);
    expect(a.headers?.["strict-transport-security"]).toBe("max-age=2592000");
    // The name is checked as well as the chain: a name Caddy has no certificate for is refused at the handshake.
    expect((await site.visit("/", { host: `nobody.${domain}` })).error).toBeDefined();
  });

  it("redirects plain HTTP to HTTPS, and answers nothing else on port 80", async () => {
    const r = await site.visit("/v1/health?x=1", { scheme: "http" });
    expect(r.status).toBe(308);
    expect(String(r.headers?.location)).toMatch(new RegExp(`^https://${domain.replaceAll(".", "\\.")}(:\\d+)?/v1/health\\?x=1$`));
    const other = await site.visit("/", { scheme: "http", host: "elsewhere.example.test" });
    expect([308, 404]).toContain(other.status); // Caddy redirects any name on port 80 to the same name over https; it serves nothing
    expect(other.body).toBe("");
  });

  it("sets the owner up over HTTPS: a Secure cookie, the same-origin check against the https address, and the server's record", async () => {
    const res = await site.setUpOwner(setupUrl);
    const cookie = (res.headers?.["set-cookie"] as unknown as string[])[0]!;
    expect(cookie).toMatch(/;\s*Secure/i);
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect((await site.visit("/v1/projects")).status).toBe(200);
    // Sign in again: the origin has to be the https address, nothing else.
    expect((await site.api("POST", "/v1/auth/sign-in", { email, password })).status).toBe(200);
    expect((await site.api("POST", "/v1/auth/sign-in", { email, password }, { origin: "https://evil.example.test" })).status).toBe(403);
    expect((await site.api("POST", "/v1/auth/sign-in", { email, password }, { origin: `http://${domain}` })).status).toBe(403);
    // The address of the server's record is the IPv4 address; the domain is its wildcard domain, where app addresses come from.
    expect(sqlIn(stack, "select address || '|' || wildcard_domain from server")).toBe(`${publicHost}|${domain}`);
    // Behind HTTPS the server still sees the visitor's address, not Caddy's: forwarded headers are believed from Caddy's address only.
    const seen = sqlIn(stack, "select ip from audit_event where action = 'auth.setup'");
    expect(seen).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(seen).not.toBe(`${stack.adminNet}.2`);
  }, 120_000);

  it("deploys an app that goes live at https://<label>.<domain> with its own certificate, and the API says so", async () => {
    await site.createApp();
    firstDeployment = await site.deploy(listens("hello 1"));
    expect(firstDeployment.status, JSON.stringify(firstDeployment.failure)).toBe("live");
    expect(firstDeployment.url).toBe(`https://${appHost}`);
    const a = await site.visit("/", { host: appHost });
    expect(a.error).toBeUndefined();
    expect(a.status).toBe(200);
    expect(a.body).toContain("hello 1");
    expect(a.cert?.names).toBe(`DNS:${appHost}`);
    expect(a.cert?.issuer).toMatch(/Caddy Local Authority/);
    firstSerial = a.cert!.serial;
    const redirect = await site.visit("/x", { host: appHost, scheme: "http" });
    expect(redirect.status).toBe(308);
    expect(String(redirect.headers?.location)).toMatch(new RegExp(`^https://${appHost.replaceAll(".", "\\.")}(:\\d+)?/x$`));
    const app = jsonOf(await site.visit("/v1/projects/demo/apps/web"));
    expect(app.url).toBe(`https://${appHost}`);
    // The deploy waited for the certificate and said so.
    const log = jsonOf(await site.visit(`/v1/deployments/${firstDeployment.id as string}/logs`));
    expect(JSON.stringify(log)).toContain(`certificate for ${appHost}`);
  }, 600_000);

  it("a failed deploy leaves the old version serving, over HTTPS", async () => {
    const failed = await site.deploy(crashes);
    expect(failed.status).toBe("failed");
    expect(failed.url).toBeNull();
    const a = await site.visit("/", { host: appHost });
    expect(a.status).toBe(200);
    expect(a.body).toContain("hello 1");
    expect(a.cert?.serial).toBe(firstSerial);
  }, 600_000);

  it("a second version goes live on the same certificate, and a rollback is as quick and keeps it", async () => {
    const second = await site.deploy(listens("hello 2"));
    expect(second.status, JSON.stringify(second.failure)).toBe("live");
    const two = await site.visit("/", { host: appHost });
    expect(two.body).toContain("hello 2");
    expect(two.cert?.serial).toBe(firstSerial); // the address is the same, so is its certificate: no second issuance

    const began = Date.now();
    const back = await site.api("POST", "/v1/projects/demo/apps/web/rollback", {});
    const took = Date.now() - began;
    expect(back.status, back.body).toBe(200);
    expect(jsonOf(back).url).toBe(`https://${appHost}`);
    expect(took, `a rollback took ${took} ms`).toBeLessThan(20_000);
    const one = await site.visit("/", { host: appHost });
    expect(one.body).toContain("hello 1");
    expect(one.cert?.serial).toBe(firstSerial);
  }, 900_000);

  it("loses nothing when the server restarts, or when Caddy does: the same certificates, the same routes", async () => {
    const serial = (await site.visit("/v1/health")).cert!.serial;
    expect(docker(["restart", stack.names.server]).status).toBe(0);
    await until("the server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", stack.names.server]).stdout.trim() === "healthy");
    await until("the dashboard over HTTPS", 60, async () => (await site.visit("/v1/health")).status === 200);
    let a = await site.visit("/", { host: appHost });
    expect(a.status).toBe(200);
    expect(a.body).toContain("hello 1");
    expect(a.cert?.serial).toBe(firstSerial);
    expect((await site.visit("/v1/health")).cert?.serial).toBe(serial);

    expect(docker(["restart", stack.names.caddy]).status).toBe(0);
    await until("the dashboard over HTTPS after Caddy restarted", 90, async () => (await site.visit("/v1/health")).status === 200);
    a = await site.visit("/", { host: appHost });
    expect(a.status).toBe(200);
    expect(a.body).toContain("hello 1");
    expect(a.cert?.serial, "the certificate came from the volume and was not made again").toBe(firstSerial);
    expect((await site.visit("/v1/health")).cert?.serial).toBe(serial);
    expect(jsonOf(await site.visit("/v1/projects/demo/apps/web")).url).toBe(`https://${appHost}`);
  }, 400_000);
});

slowDescribe("install.sh run again with a domain on a server installed by IP address", () => {
  const stack = newStack(root, false);
  const domain = `${stack.id}.example.test`;
  const oldHost = `web-demo.${publicHost.replaceAll(".", "-")}.sslip.io`;
  const newHost = `web-demo.${domain}`;
  const site = new Site(stack, publicHost);

  beforeAll(() => stack.prepare(), 300_000);
  afterAll(() => site.cleanup(), 120_000);

  it("is an ordinary IP install first: plain HTTP, a cookie that is not Secure, an app at its sslip.io address", async () => {
    const r = stack.install(["--public-url", `http://${publicHost}`], internalCa);
    expect(r.code, r.stderr.slice(-2500)).toBe(0);
    expect(r.json).toMatchObject({ ok: true, mode: "ip", appsAddress: `http://<app>-<project>[-<hash>].${publicHost.replaceAll(".", "-")}.sslip.io`, serverIp: null, tlsIssuer: null, dnsCheck: null });
    expect(r.json.setupUrl).toMatch(/^http:\/\/203\.0\.113\.9\/setup#token=/);
    const res = await site.setUpOwner(r.json.setupUrl as string);
    expect((res.headers?.["set-cookie"] as unknown as string[])[0]).not.toMatch(/;\s*Secure/i);
    await site.createApp();
    const dep = await site.deploy(listens("hello ip"));
    expect(dep.status, JSON.stringify(dep.failure)).toBe("live");
    expect(dep.url).toBe(`http://${oldHost}`);
    expect((await site.visit("/", { host: oldHost })).body).toContain("hello ip");
    expect(sqlIn(stack, "select address || '|' || coalesce(wildcard_domain, '-') from server")).toBe(`${publicHost}|-`);
  }, 900_000);

  it("ends in a clean domain-mode state: the app moves to https://<label>.<domain>, nothing is left at the old address, the record follows", async () => {
    const r = stack.install(domainFlags(domain), internalCa);
    expect(r.code, r.stderr.slice(-2500)).toBe(0);
    expect(r.json).toMatchObject({ ok: true, mode: "domain", publicUrl: `https://${domain}`, setupComplete: true, setupUrl: null, tlsIssuer: "internal" });
    expect(r.json.changed).toContain("server");
    site.scheme = "https";
    site.host = domain;
    site.cookie = "";
    site.loadCa();

    // The dashboard answers over HTTPS and redirects from HTTP. The old session cookie was for the old address: sign in again.
    expect((await site.visit("/v1/health")).status).toBe(200);
    expect((await site.visit("/v1/health", { scheme: "http" })).status).toBe(308);
    const signedIn = await site.api("POST", "/v1/auth/sign-in", { email, password });
    expect(signedIn.status, signedIn.body).toBe(200);
    expect((signedIn.headers?.["set-cookie"] as unknown as string[])[0]).toMatch(/;\s*Secure/i);
    site.cookie = (signedIn.headers?.["set-cookie"] as unknown as string[]).map((c) => c.split(";")[0]).join("; ");

    // The app that was live is served at its new address, with its own certificate, on the same container.
    const a = await until(`${newHost} to answer`, 90, async () => { const x = await site.visit("/", { host: newHost }); return x.status === 200 ? x : false; });
    expect(a.body).toContain("hello ip");
    expect(a.cert?.names).toBe(`DNS:${newHost}`);
    expect(jsonOf(await site.visit("/v1/projects/demo/apps/web")).url).toBe(`https://${newHost}`);

    // Nothing is left at the old address, on either port.
    const old = await site.visit("/", { scheme: "http", host: oldHost });
    expect(old.body).not.toContain("hello ip");
    expect(old.status).not.toBe(200);
    const oldHttps = await site.visit("/", { host: oldHost });
    expect(oldHttps.error).toBeDefined(); // no certificate for it: and none was ever asked for
    // Caddy holds exactly the control route and the app's new route, listens on 443 and has the authority's policy.
    const routes = docker(["exec", stack.names.server, "node", "-e", 'const b = process.env.CAMP_CADDY_ADMIN_URL; fetch(b + "/config/apps/http/servers/nd", { headers: { origin: new URL(b).origin } }).then((r) => r.json()).then((j) => console.log(JSON.stringify({ listen: j.listen, ids: j.routes.map((r) => r["@id"]).sort(), auto: j.automatic_https })))']).stdout.trim();
    expect(JSON.parse(routes)).toEqual({ listen: [":443"], ids: ["nd-control", `nd-route-${newHost}`].sort(), auto: {} });
    // The server's record follows: the domain is recorded, the address stays.
    expect(sqlIn(stack, "select address || '|' || wildcard_domain from server")).toBe(`${publicHost}|${domain}`);
  }, 900_000);

  it("deploys again at the new address", async () => {
    const dep = await site.deploy(listens("hello domain"));
    expect(dep.status, JSON.stringify(dep.failure)).toBe("live");
    expect(dep.url).toBe(`https://${newHost}`);
    expect((await site.visit("/", { host: newHost })).body).toContain("hello domain");
  }, 600_000);
});
