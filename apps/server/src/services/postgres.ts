import { randomBytes } from "node:crypto";
import { defaultPostgresVersion, postgresVersions } from "@onenomad/schema/entities/service";
import type { ProvisionInput, ServiceKind } from "./kinds.ts";
import { selfSignedCertificate } from "./x509.ts";

// Postgres as a data service. The image, the settings and the mount are from the 6.1 spike (docs/spikes/data.md, "Postgres").

/** Pinned to a minor; update to the newest of each major when building a release. Never `latest`. */
const images: Record<string, string> = { "16": "postgres:16.16-alpine", "17": "postgres:17.12-alpine", "18": "postgres:18.7-alpine" };

/** The image of a Postgres major; backups run their pg_dump and pg_restore from it. */
export const postgresImage = (major: string): string => images[major]!;

/** From 18 the image keeps the data in a versioned folder under `/var/lib/postgresql`; before that the volume is the data folder itself. */
export const dataPath = (major: string): string => (Number(major) >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data");

/** The spike's scaling rule, from the container's limit in MiB. */
export function settings(memoryMb: number): string[] {
  const kv = {
    shared_buffers: `${Math.floor(memoryMb / 4)}MB`,
    effective_cache_size: `${Math.floor(memoryMb / 2)}MB`,
    maintenance_work_mem: `${Math.min(Math.floor(memoryMb / 8), 64)}MB`,
    work_mem: memoryMb >= 512 ? "8MB" : "4MB",
    max_connections: memoryMb <= 256 ? "50" : "100",
    wal_compression: "on",
    max_wal_size: "512MB",
  };
  return Object.entries(kv).flatMap(([k, v]) => ["-c", `${k}=${v}`]);
}

/**
 * Who may connect how. From the service's own private network (an attached app: the gateway excluded, since a published port arrives from it)
 * a password is enough; from anywhere else, only over TLS.
 */
export const hba = (n: { subnet: string; gateway: string }): string => [
  "local all all trust",
  `hostnossl all all ${n.gateway}/32 reject`,
  `host all all ${n.subnet} scram-sha-256`,
  "hostssl all all all scram-sha-256",
].join("\n");

// Runs as root in the container: puts the certificate, key and access rules in place for the postgres user, forgets them in the environment, starts the image's own entrypoint.
const prepare = [
  "set -e", "d=/run/nomad-pg", "mkdir -p $d",
  'printf "%s\\n" "$NOMAD_TLS_CERT" > $d/server.crt', 'printf "%s\\n" "$NOMAD_TLS_KEY" > $d/server.key', 'printf "%s\\n" "$NOMAD_HBA" > $d/pg_hba.conf',
  "chown postgres $d/* && chmod 600 $d/server.key", "unset NOMAD_TLS_CERT NOMAD_TLS_KEY NOMAD_HBA",
  'exec docker-entrypoint.sh "$@"',
].join("\n");

export const postgres: ServiceKind = {
  versions: postgresVersions,
  defaultVersion: defaultPostgresVersion,
  defaultVariable: "DATABASE_URL",
  port: 5432,
  defaultMemoryMb: 256,
  newCredentials() {
    const tls = selfSignedCertificate("postgres");
    return { database: "app", user: "app", password: randomBytes(24).toString("base64url"), tlsCert: tls.cert, tlsKey: tls.key };
  },
  container(i: ProvisionInput) {
    const c = i.credentials;
    return {
      id: i.id, image: images[i.version]!, alias: i.slug, port: 5432, dataPath: dataPath(i.version), memoryBytes: i.memoryMb * 1024 * 1024,
      env: { POSTGRES_USER: c.user!, POSTGRES_PASSWORD: c.password!, POSTGRES_DB: c.database!, NOMAD_TLS_CERT: c.tlsCert!, NOMAD_TLS_KEY: c.tlsKey!, NOMAD_HBA: hba(i.network) },
      entrypoint: ["sh", "-c", prepare, "--"],
      command: ["postgres", ...settings(i.memoryMb), "-c", "ssl=on", "-c", "ssl_cert_file=/run/nomad-pg/server.crt", "-c", "ssl_key_file=/run/nomad-pg/server.key", "-c", "hba_file=/run/nomad-pg/pg_hba.conf"],
      // Over TCP, so it passes only once the real server listens (the image's first-start server listens on its socket alone).
      healthCommand: 'pg_isready -q -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
      ...(i.hostPort ? { hostPort: i.hostPort } : {}),
    };
  },
  connectionUrl(c, host, port, external) {
    return `postgresql://${c.user}:${c.password}@${host}:${port}/${c.database}${external ? "?sslmode=require" : ""}`;
  },
};
