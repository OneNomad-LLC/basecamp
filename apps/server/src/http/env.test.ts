import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { parseTrustProxy, readSettings, SettingsError } from "./env.ts";

const base = { CAMP_DATABASE_URL: "postgres://u:p@h/db", CAMP_DATA_DIR: "/data", CAMP_PUBLIC_BASE_URL: "https://deploy.example.com" };

describe("readSettings", () => {
  it("fills defaults", () => {
    expect(readSettings(base)).toMatchObject({
      databaseUrl: "postgres://u:p@h/db", host: "127.0.0.1", port: 3000, caddyAdminUrl: "http://127.0.0.1:2019",
      trustProxy: false, logLevel: "info", appsNetwork: "nomad-apps", projectNetworkPool: "10.201.0.0/16", hostLevel: 1, caddyContainer: "nomad-caddy",
    });
    expect(readSettings(base).keyFile.replaceAll("\\", "/")).toBe("/data/secret.key");
  });

  it("points at github.com and api.github.com unless told otherwise, and refuses an address with a path", () => {
    expect(readSettings(base)).toMatchObject({ githubWebUrl: "https://github.com", githubApiUrl: "https://api.github.com" });
    expect(readSettings({ ...base, CAMP_GITHUB_WEB_URL: "http://127.0.0.1:4000/", CAMP_GITHUB_API_URL: "http://127.0.0.1:4000" }))
      .toMatchObject({ githubWebUrl: "http://127.0.0.1:4000", githubApiUrl: "http://127.0.0.1:4000" });
    expect(() => readSettings({ ...base, CAMP_GITHUB_API_URL: "https://ghe.example.com/api/v3" })).toThrow(/CAMP_GITHUB_API_URL must be a full URL with no path/);
  });

  it("leaves the DNS providers at their own addresses unless a test points one elsewhere", () => {
    expect(readSettings(base).dnsApiUrls).toEqual({});
    expect(readSettings({ ...base, CAMP_DNS_API_URL_PORKBUN: "http://10.0.0.1:4000/" }).dnsApiUrls).toEqual({ porkbun: "http://10.0.0.1:4000" });
    expect(() => readSettings({ ...base, CAMP_DNS_API_URL_CLOUDFLARE: "nope" })).toThrow(/CAMP_DNS_API_URL_CLOUDFLARE must be a full URL/);
  });

  it("accepts a public base URL with or without a trailing slash, and refuses one with a path, query or other scheme", () => {
    expect(() => readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "http://203.0.113.5:8080/" })).not.toThrow();
    for (const bad of ["https://deploy.example.com/app", "https://deploy.example.com/?x=1", "https://deploy.example.com/#top", "ftp://deploy.example.com", "deploy.example.com"]) {
      expect(() => readSettings({ ...base, CAMP_PUBLIC_BASE_URL: bad }), bad).toThrow(SettingsError);
    }
  });

  it("reads overrides", () => {
    const s = readSettings({ ...base, CAMP_PORT: "8080", CAMP_HOST: "0.0.0.0", CAMP_TRUST_PROXY: "true", CAMP_KEY_FILE: "/k", CAMP_CADDY_ADMIN_URL: "http://caddy:2019" });
    expect(s).toMatchObject({ port: 8080, host: "0.0.0.0", trustProxy: true, keyFile: "/k", caddyAdminUrl: "http://caddy:2019" });
  });

  it("domain mode: an https public URL means the server and its apps sit under that domain; http means IP mode", () => {
    expect(readSettings(base)).toMatchObject({ appsDomain: "deploy.example.com", tlsIssuer: "acme", serverIp: null, acmeEmail: null, caddyHttpsUrl: null });
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "https://Basecamp.OneNomad.dev/" }).appsDomain).toBe("basecamp.onenomad.dev");
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "http://203.0.113.5", CAMP_TLS_ISSUER: "internal" })).toMatchObject({ appsDomain: null, caddyHttpsUrl: null });
  });

  it("IP mode with HTTPS: an https public URL that is an IPv4 address means a certificate for the address, not a domain", () => {
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "https://203.0.113.5" })).toMatchObject({ appsDomain: null, ipTls: true, caddyHttpsUrl: null });
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "https://203.0.113.5", CAMP_CADDY_ADMIN_URL: "http://10.255.77.2:2019" }).caddyHttpsUrl).toBe("https://10.255.77.2");
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "http://203.0.113.5" }).ipTls).toBe(false);
    expect(readSettings(base).ipTls).toBe(false);
  });

  it("refuses an https public URL that is an IPv6 address", () => {
    expect(() => readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "https://[2001:db8::1]" })).toThrow(/IPv6/);
  });

  it("reads where certificates come from, the server's address and the authority's contact, and refuses a typo", () => {
    expect(readSettings({ ...base, CAMP_TLS_ISSUER: "internal", CAMP_SERVER_IP: "104.131.175.55", CAMP_ACME_EMAIL: "ops@example.com" }))
      .toMatchObject({ tlsIssuer: "internal", serverIp: "104.131.175.55", acmeEmail: "ops@example.com" });
    expect(readSettings({ ...base, CAMP_TLS_ISSUER: "acme-staging", CAMP_SERVER_IP: "", CAMP_ACME_EMAIL: " " })).toMatchObject({ tlsIssuer: "acme-staging", serverIp: null, acmeEmail: null });
    expect(() => readSettings({ ...base, CAMP_TLS_ISSUER: "letsencrypt" })).toThrow(/CAMP_TLS_ISSUER must be one of acme, acme-staging, internal/);
    expect(() => readSettings({ ...base, CAMP_SERVER_IP: "deploy.example.com" })).toThrow(/CAMP_SERVER_IP must be an IPv4 address/);
    expect(() => readSettings({ ...base, CAMP_ACME_EMAIL: "not an email" })).toThrow(/CAMP_ACME_EMAIL must be an email address/);
  });

  it("domain mode reaches Caddy's HTTPS listener at the host of the admin address, unless told otherwise", () => {
    const admin = { ...base, CAMP_CADDY_ADMIN_URL: "http://10.255.77.2:2019" };
    expect(readSettings(admin).caddyHttpsUrl).toBe("https://10.255.77.2");
    expect(readSettings({ ...admin, CAMP_CADDY_HTTPS_URL: "https://127.0.0.1:8443" }).caddyHttpsUrl).toBe("https://127.0.0.1:8443");
    // A test that publishes Caddy elsewhere gave the HTTP address: the default does not guess the HTTPS one.
    expect(readSettings({ ...admin, CAMP_CADDY_HTTP_URL: "http://127.0.0.1:8080" }).caddyHttpsUrl).toBeNull();
    expect(readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "http://203.0.113.5", CAMP_CADDY_ADMIN_URL: "http://10.255.77.2:2019" }).caddyHttpsUrl).toBeNull();
    expect(() => readSettings({ ...base, CAMP_CADDY_HTTPS_URL: "nonsense" })).toThrow(/CAMP_CADDY_HTTPS_URL/);
  });

  it("reads the apps network name", () => {
    expect(readSettings({ ...base, CAMP_APPS_NETWORK: "my-apps" }).appsNetwork).toBe("my-apps");
    expect(readSettings({ ...base, CAMP_APPS_NETWORK: "  " }).appsNetwork).toBe("nomad-apps");
  });

  it("reads the project network pool and the proxy's container name", () => {
    expect(readSettings(base)).toMatchObject({ projectNetworkPool: "10.201.0.0/16", caddyContainer: "nomad-caddy" });
    expect(readSettings({ ...base, CAMP_PROJECT_NETWORK_POOL: "10.50.0.0/20", CAMP_CADDY_CONTAINER: "x-caddy" })).toMatchObject({ projectNetworkPool: "10.50.0.0/20", caddyContainer: "x-caddy" });
    expect(() => readSettings({ ...base, CAMP_PROJECT_NETWORK_POOL: "10.50.0.0/28" })).toThrow(/CAMP_PROJECT_NETWORK_POOL.*too small/);
    expect(() => readSettings({ ...base, CAMP_PROJECT_NETWORK_POOL: "nonsense" })).toThrow(/CAMP_PROJECT_NETWORK_POOL/);
  });

  it("reads the host level, 1 when the installer did not write one", () => {
    expect(readSettings(base).hostLevel).toBe(1);
    expect(readSettings({ ...base, CAMP_HOST_LEVEL: "2" }).hostLevel).toBe(2);
    expect(() => readSettings({ ...base, CAMP_HOST_LEVEL: "two" })).toThrow(/CAMP_HOST_LEVEL/);
  });

  it("reads who to trust for forwarded headers", () => {
    expect(readSettings({ ...base, CAMP_TRUST_PROXY: "false" }).trustProxy).toBe(false);
    expect(readSettings({ ...base, CAMP_TRUST_PROXY: "10.255.77.2" }).trustProxy).toEqual(["10.255.77.2"]);
    expect(readSettings({ ...base, CAMP_TRUST_PROXY: " 10.255.77.2 , 172.16.0.0/12,::1 " }).trustProxy).toEqual(["10.255.77.2", "172.16.0.0/12", "::1"]);
  });

  it.each(["CAMP_DATABASE_URL", "CAMP_DATA_DIR", "CAMP_PUBLIC_BASE_URL"])("names %s when it is missing", (name) => {
    const env: Record<string, string> = { ...base };
    delete env[name];
    expect(() => readSettings(env)).toThrow(new RegExp(`${name} is not set`));
    expect(() => readSettings(env)).toThrow(SettingsError);
  });

  it("explains a bad port or URL", () => {
    expect(() => readSettings({ ...base, CAMP_PORT: "abc" })).toThrow(/CAMP_PORT must be a whole number/);
    expect(() => readSettings({ ...base, CAMP_PUBLIC_BASE_URL: "deploy.example.com" })).toThrow(/CAMP_PUBLIC_BASE_URL must be a full URL/);
  });
});

describe("parseTrustProxy with Fastify", () => {
  it("believes X-Forwarded-For from a listed address only", async () => {
    const f = Fastify({ trustProxy: parseTrustProxy("10.255.77.2") });
    f.get("/ip", (req) => req.ip);
    const ask = async (remoteAddress: string) => (await f.inject({ url: "/ip", remoteAddress, headers: { "x-forwarded-for": "9.9.9.9" } })).body;
    expect(await ask("10.255.77.2")).toBe("9.9.9.9");
    expect(await ask("172.20.0.5")).toBe("172.20.0.5");
    await f.close();
  });
});

describe("parseTrustProxy", () => {
  it("keeps true, false and unset", () => {
    expect([parseTrustProxy("true"), parseTrustProxy("false"), parseTrustProxy(undefined)]).toEqual([true, false, false]);
  });
  it("accepts addresses, ranges and proxy-addr keywords", () => {
    expect(parseTrustProxy("loopback,fd00::/8,192.0.2.1/32")).toEqual(["loopback", "fd00::/8", "192.0.2.1/32"]);
  });
  it.each(["yes", "1", "10.0.0.1/33", "::1/129", "10.0.0.1/", "10.0.0/8", "10.0.0.1/8/8", ",", "10.0.0.1, evil"])("refuses %j and says what to write", (raw) => {
    expect(() => parseTrustProxy(raw)).toThrow(SettingsError);
    expect(() => parseTrustProxy(raw)).toThrow(/CAMP_TRUST_PROXY must be true, false, or a list/);
  });
});
