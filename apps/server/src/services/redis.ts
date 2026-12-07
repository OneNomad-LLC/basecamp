import { randomBytes } from "node:crypto";
import { defaultRedisVersion, redisMemoryDefaultMb, redisVersions } from "@onenomad/schema/entities/service";
import type { ProvisionInput, ServiceKind } from "./kinds.ts";

// Redis as a data service, run as Valkey (BSD-licensed, the same protocol and URL form; it reports itself as Redis 7.2). From the 6.1 spike (docs/spikes/data.md, "Redis or Valkey").

/** Pinned to the patch release; update when building a release. Never `latest`. */
const images: Record<string, string> = { "9": "valkey/valkey:9.2.1-alpine3.24" };

/**
 * The spike's settings, from the container's limit in MiB: the append-only file synced every second plus the default snapshot lines (the data
 * is on the volume), and `maxmemory` at 75% of the limit so a snapshot's or rewrite's fork has room. `noeviction`: a full instance fails writes
 * instead of silently dropping keys, which is what a queue or a session store wants.
 */
export function settings(memoryMb: number): string[] {
  return [
    "--appendonly", "yes", "--appendfsync", "everysec",
    "--save", "3600 1 300 100 60 10000",
    "--maxmemory", `${Math.floor(memoryMb * 0.75)}mb`, "--maxmemory-policy", "noeviction",
  ];
}

// The password reaches the server and the health check through REDISCLI_AUTH (which valkey-cli reads itself), so it is in neither command line.
// Docker's own entrypoint then drops root and fixes the volume's owner.
const start = 'exec docker-entrypoint.sh valkey-server --requirepass "$REDISCLI_AUTH" "$@"';

export const redis: ServiceKind = {
  versions: redisVersions,
  defaultVersion: defaultRedisVersion,
  defaultVariable: "REDIS_URL",
  port: 6379,
  defaultMemoryMb: redisMemoryDefaultMb,
  neverPublic: "Redis is only for apps on the private network: it has no TLS and a password alone is not enough protection for the internet.",
  newCredentials() {
    return { user: "default", password: randomBytes(24).toString("base64url") };
  },
  container(i: ProvisionInput) {
    return {
      id: i.id, image: images[i.version]!, alias: i.slug, port: 6379, dataPath: "/data", memoryBytes: i.memoryMb * 1024 * 1024,
      env: { REDISCLI_AUTH: i.credentials.password! },
      entrypoint: ["sh", "-c", start, "--"],
      command: settings(i.memoryMb),
      // A wrong or missing password answers an error, not PONG, so the grep is what makes it a real check.
      healthCommand: "valkey-cli ping | grep -q PONG",
    };
  },
  connectionUrl(c, host, port) {
    return `redis://${c.user}:${c.password}@${host}:${port}`;
  },
};
