import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { parseTrustProxy, readSettings, SettingsError } from "./env.ts";

const base = { ND_DATABASE_URL: "postgres://u:p@h/db", ND_DATA_DIR: "/data", ND_PUBLIC_BASE_URL: "https://deploy.example.com" };

describe("readSettings", () => {
  it("fills defaults", () => {
    expect(readSettings(base)).toMatchObject({
      databaseUrl: "postgres://u:p@h/db", host: "127.0.0.1", port: 3000, caddyAdminUrl: "http://127.0.0.1:2019",
      trustProxy: false, logLevel: "info", appsNetwork: "nomad-apps",
    });
    expect(readSettings(base).keyFile.replaceAll("\\", "/")).toBe("/data/secret.key");
  });

  it("accepts a public base URL with or without a trailing slash, and refuses one with a path, query or other scheme", () => {
    expect(() => readSettings({ ...base, ND_PUBLIC_BASE_URL: "http://203.0.113.5:8080/" })).not.toThrow();
    for (const bad of ["https://deploy.example.com/app", "https://deploy.example.com/?x=1", "https://deploy.example.com/#top", "ftp://deploy.example.com", "deploy.example.com"]) {
      expect(() => readSettings({ ...base, ND_PUBLIC_BASE_URL: bad }), bad).toThrow(SettingsError);
    }
  });

  it("reads overrides", () => {
    const s = readSettings({ ...base, ND_PORT: "8080", ND_HOST: "0.0.0.0", ND_TRUST_PROXY: "true", ND_KEY_FILE: "/k", ND_CADDY_ADMIN_URL: "http://caddy:2019" });
    expect(s).toMatchObject({ port: 8080, host: "0.0.0.0", trustProxy: true, keyFile: "/k", caddyAdminUrl: "http://caddy:2019" });
  });

  it("reads the apps network name", () => {
    expect(readSettings({ ...base, ND_APPS_NETWORK: "my-apps" }).appsNetwork).toBe("my-apps");
    expect(readSettings({ ...base, ND_APPS_NETWORK: "  " }).appsNetwork).toBe("nomad-apps");
  });

  it("reads who to trust for forwarded headers", () => {
    expect(readSettings({ ...base, ND_TRUST_PROXY: "false" }).trustProxy).toBe(false);
    expect(readSettings({ ...base, ND_TRUST_PROXY: "10.255.77.2" }).trustProxy).toEqual(["10.255.77.2"]);
    expect(readSettings({ ...base, ND_TRUST_PROXY: " 10.255.77.2 , 172.16.0.0/12,::1 " }).trustProxy).toEqual(["10.255.77.2", "172.16.0.0/12", "::1"]);
  });

  it.each(["ND_DATABASE_URL", "ND_DATA_DIR", "ND_PUBLIC_BASE_URL"])("names %s when it is missing", (name) => {
    const env: Record<string, string> = { ...base };
    delete env[name];
    expect(() => readSettings(env)).toThrow(new RegExp(`${name} is not set`));
    expect(() => readSettings(env)).toThrow(SettingsError);
  });

  it("explains a bad port or URL", () => {
    expect(() => readSettings({ ...base, ND_PORT: "abc" })).toThrow(/ND_PORT must be a whole number/);
    expect(() => readSettings({ ...base, ND_PUBLIC_BASE_URL: "deploy.example.com" })).toThrow(/ND_PUBLIC_BASE_URL must be a full URL/);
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
    expect(() => parseTrustProxy(raw)).toThrow(/ND_TRUST_PROXY must be true, false, or a list/);
  });
});
