import { describe, expect, it } from "vitest";
import { caddyHttpUrlFor, readSettings, SettingsError } from "../src/http/env.ts";

const base = { ND_DATABASE_URL: "postgres://x", ND_DATA_DIR: "/d", ND_PUBLIC_BASE_URL: "http://203.0.113.5" };

describe("where the server probes the proxy (B9)", () => {
  it("is Caddy's own address on port 80 when the admin address is not this machine (the installed stack)", () => {
    expect(caddyHttpUrlFor("http://10.255.77.2:2019")).toBe("http://10.255.77.2");
    expect(readSettings({ ...base, ND_CADDY_ADMIN_URL: "http://10.255.77.2:2019" }).caddyHttpUrl).toBe("http://10.255.77.2");
  });

  it("is nothing when the admin address is this machine: its ports are published somewhere the server cannot know", () => {
    expect(readSettings(base).caddyHttpUrl).toBeNull();
    expect(caddyHttpUrlFor("http://localhost:2019")).toBeNull();
    expect(caddyHttpUrlFor("http://[::1]:2019")).toBeNull();
  });

  it("can be set, and a bad value is refused by name", () => {
    expect(readSettings({ ...base, ND_CADDY_HTTP_URL: "http://127.0.0.1:8080" }).caddyHttpUrl).toBe("http://127.0.0.1:8080");
    expect(() => readSettings({ ...base, ND_CADDY_HTTP_URL: "nonsense" })).toThrow(SettingsError);
    expect(() => readSettings({ ...base, ND_CADDY_HTTP_URL: "nonsense" })).toThrow(/ND_CADDY_HTTP_URL/);
  });
});
