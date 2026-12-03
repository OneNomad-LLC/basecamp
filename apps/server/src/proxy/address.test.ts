import { describe, expect, it } from "vitest";
import { autoAddress, bareHost } from "./address.ts";

const base = { appSlug: "web", projectSlug: "tidewater", serverIp: "203.0.113.24" };
const label = (host: string) => host.split(".")[0] ?? "";
const isDnsLabel = (l: string) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l) && l.length <= 63;

describe("autoAddress", () => {
  it("builds the sslip.io form from the SOW", () => {
    expect(autoAddress(base)).toBe("web-tidewater.203-0-113-24.sslip.io");
  });

  it("is deterministic", () => {
    expect(autoAddress(base)).toBe(autoAddress({ ...base }));
  });

  it("adds a preview branch, cleaned and hashed", () => {
    const a = autoAddress({ ...base, previewBranch: "feat/Login Page" });
    expect(a).toMatch(/^web-tidewater-feat-login-page-[0-9a-f]{8}\.203-0-113-24\.sslip\.io$/);
    expect(autoAddress({ ...base, previewBranch: "feat-login-page" })).not.toBe(a);
    expect(autoAddress({ ...base, previewBranch: "pr-12" })).toBe("web-tidewater-pr-12.203-0-113-24.sslip.io");
  });

  it("keeps names that differ only in case or punctuation apart", () => {
    const names = ["Web App", "web-app", "web_app", "WEB  APP"].map((appSlug) => autoAddress({ ...base, appSlug }));
    expect(new Set(names).size).toBe(4);
    for (const n of names) expect(isDnsLabel(label(n))).toBe(true);
  });

  it("shortens long names to 63 characters and keeps different long names apart", () => {
    const long = "a".repeat(100);
    const one = autoAddress({ ...base, appSlug: long });
    const two = autoAddress({ ...base, appSlug: long + "b" });
    expect(label(one).length).toBeLessThanOrEqual(63);
    expect(label(one)).not.toBe(label(two));
    expect(isDnsLabel(label(one))).toBe(true);
  });

  it("never leaves a hyphen at either end or doubles up", () => {
    for (const appSlug of ["-web-", "--", "web--app", "a".repeat(54) + "-b", "ünï cödé", "日本語", ""]) {
      const l = label(autoAddress({ ...base, appSlug }));
      expect(isDnsLabel(l), `${appSlug} -> ${l}`).toBe(true);
      expect(l).not.toContain("--");
    }
  });

  it("gives every pair of valid slugs its own address (B1), and keeps today's address for slugs without a dash", () => {
    const slugs = ["a", "b", "c", "ab", "a-b", "b-c", "a-b-c", "c-b-a", "a-b-c-d", "b-c-d", "d", "c-d", "x".repeat(63), `${"x".repeat(30)}-${"y".repeat(32)}`];
    const seen = new Map<string, string>();
    for (const appSlug of slugs) {
      for (const projectSlug of slugs) {
        const host = autoAddress({ ...base, appSlug, projectSlug });
        expect(isDnsLabel(label(host)), host).toBe(true);
        expect(seen.get(host), `${appSlug}/${projectSlug} and ${seen.get(host)}`).toBeUndefined();
        seen.set(host, `${appSlug}/${projectSlug}`);
        if (!appSlug.includes("-") && !projectSlug.includes("-") && appSlug.length + projectSlug.length < 62) expect(label(host)).toBe(`${appSlug}-${projectSlug}`);
      }
    }
    expect(autoAddress({ ...base, appSlug: "a-b", projectSlug: "c" })).not.toBe(autoAddress({ ...base, appSlug: "a", projectSlug: "b-c" }));
  });

  it("handles IPv6 addresses", () => {
    expect(autoAddress({ ...base, serverIp: "2001:db8::1" })).toBe("web-tidewater.2001-db8--1.sslip.io");
    expect(autoAddress({ ...base, serverIp: "2001:DB8:0:0:0:0:0:1" })).toBe("web-tidewater.2001-db8-0-0-0-0-0-1.sslip.io");
    expect(autoAddress({ ...base, serverIp: "::1" })).toBe("web-tidewater.0--1.sslip.io");
    expect(autoAddress({ ...base, serverIp: "fe80::" })).toBe("web-tidewater.fe80--0.sslip.io");
    for (const ip of ["::1", "fe80::", "2001:db8::1", "::ffff:192.0.2.1"]) {
      const host = autoAddress({ ...base, serverIp: ip });
      expect(host.split(".").every((l) => l === "" || isDnsLabel(l))).toBe(true);
    }
  });

  it("rejects a server address that is not an IP", () => {
    for (const serverIp of ["", "example.com", "1.2.3", "fe80::1%eth0"]) {
      expect(() => autoAddress({ ...base, serverIp })).toThrow(/not an IP address/);
    }
  });

  it("reads a stored address that still carries a port or brackets (installs made before setup stored the bare host)", () => {
    expect(bareHost("203.0.113.5:8080")).toBe("203.0.113.5");
    expect(bareHost("[2001:db8::1]")).toBe("2001:db8::1");
    expect(bareHost("[2001:db8::1]:8080")).toBe("2001:db8::1");
    expect(bareHost("2001:db8::1")).toBe("2001:db8::1");
    expect(bareHost("example.com:3000")).toBe("example.com");
    expect(autoAddress({ ...base, serverIp: "203.0.113.24:8080" })).toBe(autoAddress(base));
    expect(autoAddress({ ...base, serverIp: "[2001:db8::1]:443" })).toBe(autoAddress({ ...base, serverIp: "2001:db8::1" }));
  });

  it("says a domain name is not usable, with the name it was given and without the port", () => {
    expect(() => autoAddress({ ...base, serverIp: "deploy.example.com:8443" })).toThrow(/"deploy\.example\.com" is not an IP address/);
  });
});

describe("autoAddress with a domain (task 1.49)", () => {
  const domain = "basecamp.onenomad.dev";
  it("puts the label one level below the domain, with no IP in it", () => {
    expect(autoAddress({ ...base, domain })).toBe("web-tidewater.basecamp.onenomad.dev");
    expect(autoAddress({ ...base, serverIp: "not an ip at all", domain })).toBe("web-tidewater.basecamp.onenomad.dev");
  });

  it("keeps the label rules: a hash for a dash in a slug, the preview branch part, 63 characters", () => {
    expect(autoAddress({ ...base, appSlug: "my-app", domain })).toMatch(/^my-app-tidewater-[0-9a-f]{8}\.basecamp\.onenomad\.dev$/);
    expect(autoAddress({ ...base, previewBranch: "pr-12", domain })).toBe("web-tidewater-pr-12.basecamp.onenomad.dev");
    expect(label(autoAddress({ ...base, appSlug: "a".repeat(100), domain })).length).toBeLessThanOrEqual(63);
  });

  it("has the same label as the sslip.io form for every input, so a re-run of the installer moves an address and never renames one", () => {
    for (const appSlug of ["web", "my-app", "Web App", "x".repeat(70)]) {
      expect(label(autoAddress({ ...base, appSlug, domain }))).toBe(label(autoAddress({ ...base, appSlug })));
    }
  });

  it("lower-cases the domain", () => {
    expect(autoAddress({ ...base, domain: "Basecamp.OneNomad.dev" })).toBe("web-tidewater.basecamp.onenomad.dev");
  });
});
