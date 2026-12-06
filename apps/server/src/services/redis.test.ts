import { describe, expect, it } from "vitest";
import { kinds } from "./kinds.ts";
import { redis, settings } from "./redis.ts";

const input = (memoryMb: number, version = "9") => ({ id: "svc_x", slug: "cache", version, memoryMb, credentials: redis.newCredentials(), network: { subnet: "172.20.0.0/16", gateway: "172.20.0.1" }, extensions: [] });

describe("the redis kind", () => {
  it("is registered, with one major, REDIS_URL, 6379 and 128 MiB by default", () => {
    expect(kinds.redis).toBe(redis);
    expect(redis).toMatchObject({ versions: ["9"], defaultVersion: "9", defaultVariable: "REDIS_URL", port: 6379, defaultMemoryMb: 128 });
    expect(redis.neverPublic).toBeTruthy();
  });

  it("makes a strong password for the default user, new every time", () => {
    const a = redis.newCredentials();
    expect(a.user).toBe("default");
    expect(a.password).toMatch(/^[\w-]{32}$/);
    expect(redis.newCredentials().password).not.toBe(a.password);
  });

  it("gives the URL the clients expect: the default user and the password, the private host, no database path", () => {
    expect(redis.connectionUrl({ user: "default", password: "pw" }, "cache", 6379, false)).toBe("redis://default:pw@cache:6379");
  });
});

describe("the settings follow the memory limit (the 6.1 spike)", () => {
  it("keeps the append-only file and the default snapshots, never evicts, and takes 75% of the limit for maxmemory", () => {
    expect(settings(128)).toEqual([
      "--appendonly", "yes", "--appendfsync", "everysec", "--save", "3600 1 300 100 60 10000", "--maxmemory", "96mb", "--maxmemory-policy", "noeviction",
    ]);
    expect(settings(1024)).toContain("768mb");
    expect(settings(130)[settings(130).indexOf("--maxmemory") + 1]).toBe("97mb"); // rounded down
  });
});

describe("the container", () => {
  it("runs the pinned Valkey image with the volume at /data, never published, the limit in bytes", () => {
    const c = redis.container(input(128));
    expect(c).toMatchObject({ image: "valkey/valkey:9.2.1-alpine3.24", alias: "cache", port: 6379, dataPath: "/data", memoryBytes: 128 * 1024 * 1024, command: settings(128) });
    expect(c.hostPort).toBeUndefined();
  });

  it("keeps the password out of the command line and the health check: it travels as REDISCLI_AUTH", () => {
    const i = input(128);
    const c = redis.container(i);
    const password = i.credentials.password!;
    expect(c.env).toEqual({ REDISCLI_AUTH: password });
    expect(JSON.stringify([c.entrypoint, c.command, c.healthCommand])).not.toContain(password);
    expect(c.entrypoint!.join(" ")).toContain('--requirepass "$REDISCLI_AUTH"');
    // A wrong password answers an error text and exits 0, so the check looks for the answer itself.
    expect(c.healthCommand).toBe("valkey-cli ping | grep -q PONG");
  });
});
