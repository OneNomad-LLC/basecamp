import { describe, expect, it } from "vitest";
import { readSettings, SettingsError } from "./env.ts";

const base = { ND_DATABASE_URL: "postgres://u:p@h/db", ND_DATA_DIR: "/data", ND_PUBLIC_BASE_URL: "https://deploy.example.com" };

describe("readSettings", () => {
  it("fills defaults", () => {
    expect(readSettings(base)).toMatchObject({
      databaseUrl: "postgres://u:p@h/db", host: "127.0.0.1", port: 3000, caddyAdminUrl: "http://127.0.0.1:2019",
      trustProxy: false, logLevel: "info", appsNetwork: "nomad-apps",
    });
    expect(readSettings(base).keyFile.replaceAll("\\", "/")).toBe("/data/secret.key");
  });

  it("reads overrides", () => {
    const s = readSettings({ ...base, ND_PORT: "8080", ND_HOST: "0.0.0.0", ND_TRUST_PROXY: "true", ND_KEY_FILE: "/k", ND_CADDY_ADMIN_URL: "http://caddy:2019" });
    expect(s).toMatchObject({ port: 8080, host: "0.0.0.0", trustProxy: true, keyFile: "/k", caddyAdminUrl: "http://caddy:2019" });
  });

  it("reads the apps network name", () => {
    expect(readSettings({ ...base, ND_APPS_NETWORK: "my-apps" }).appsNetwork).toBe("my-apps");
    expect(readSettings({ ...base, ND_APPS_NETWORK: "  " }).appsNetwork).toBe("nomad-apps");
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
