import { createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { dataPath, hba, postgres, postgresImage, settings } from "./postgres.ts";
import { selfSignedCertificate } from "./x509.ts";

const base = { id: "svc_x", slug: "main", memoryMb: 256, credentials: postgres.newCredentials(), network: { subnet: "172.20.0.0/16", gateway: "172.20.0.1" }, extensions: [] as string[] };

describe("where the volume goes", () => {
  it("is /var/lib/postgresql from 18 and the data folder itself before", () => {
    expect(dataPath("18")).toBe("/var/lib/postgresql");
    expect(dataPath("19")).toBe("/var/lib/postgresql");
    expect(dataPath("17")).toBe("/var/lib/postgresql/data");
    expect(dataPath("16")).toBe("/var/lib/postgresql/data");
  });

  it("is what the container is started with", () => {
    expect(postgres.container({ ...base, version: "16" }).dataPath).toBe("/var/lib/postgresql/data");
    expect(postgres.container({ ...base, version: "18" })).toMatchObject({ dataPath: "/var/lib/postgresql", image: "postgres:18.7-alpine", alias: "main", memoryBytes: 256 * 1024 * 1024 });
    expect(postgres.container({ ...base, version: "18" }).hostPort).toBeUndefined();
    expect(postgres.container({ ...base, version: "18", hostPort: 41234 }).hostPort).toBe(41234);
  });
});

describe("the image", () => {
  it("stays the pinned Alpine one for a plain database", () => {
    expect(["16", "17", "18"].map((v) => postgresImage(v))).toEqual(["postgres:16.16-alpine", "postgres:17.12-alpine", "postgres:18.7-alpine"]);
    expect(postgres.container({ ...base, version: "17" }).image).toBe("postgres:17.12-alpine");
    expect(postgres.container({ ...base, version: "17" }).env.NOMAD_INIT_SQL).toBeUndefined();
  });

  it("is pgvector's, pinned to a release and its distribution, for a database with the vector extension, which its first start makes", () => {
    expect(["16", "17", "18"].map((v) => postgresImage(v, ["vector"]))).toEqual(["pgvector/pgvector:0.8.7-pg16-bookworm", "pgvector/pgvector:0.8.7-pg17-bookworm", "pgvector/pgvector:0.8.7-pg18-bookworm"]);
    const c = postgres.container({ ...base, version: "18", extensions: ["vector"] });
    expect(c).toMatchObject({ image: "pgvector/pgvector:0.8.7-pg18-bookworm", dataPath: "/var/lib/postgresql" });
    expect(c.env.NOMAD_INIT_SQL).toBe("CREATE EXTENSION IF NOT EXISTS vector;");
    expect(postgres.container({ ...base, version: "16", extensions: ["vector"] }).dataPath).toBe("/var/lib/postgresql/data");
  });
});

describe("the settings follow the memory limit (the 6.1 spike's rule)", () => {
  const asObject = (mb: number) => Object.fromEntries(settings(mb).filter((_, i) => i % 2 === 1).map((kv) => kv.split("=") as [string, string]));
  it("gives 256 MiB the spike's values", () => {
    expect(asObject(256)).toEqual({ shared_buffers: "64MB", effective_cache_size: "128MB", maintenance_work_mem: "32MB", work_mem: "4MB", max_connections: "50", wal_compression: "on", max_wal_size: "512MB" });
  });
  it("scales up, with a cap on maintenance memory, more work memory from 512 MiB and more connections above 256", () => {
    expect(asObject(1024)).toMatchObject({ shared_buffers: "256MB", effective_cache_size: "512MB", maintenance_work_mem: "64MB", work_mem: "8MB", max_connections: "100" });
    expect(asObject(4096).maintenance_work_mem).toBe("64MB");
  });
});

describe("who may connect how", () => {
  it("lets the private network in with a password, refuses its gateway without TLS, and asks everyone else for TLS", () => {
    expect(hba({ subnet: "172.20.0.0/16", gateway: "172.20.0.1" }).split("\n")).toEqual([
      "local all all trust",
      "hostnossl all all 172.20.0.1/32 reject",
      "host all all 172.20.0.0/16 scram-sha-256",
      "hostssl all all all scram-sha-256",
    ]);
  });
});

describe("the self-signed certificate", () => {
  it("is a certificate Node and OpenSSL can read: self-signed, named, valid for years, with a P-256 key", () => {
    const { cert, key } = selfSignedCertificate("postgres", new Date("2026-12-04T00:00:00Z"));
    const x = new X509Certificate(cert);
    expect(x.subject).toBe("CN=postgres");
    expect(x.issuer).toBe("CN=postgres");
    expect(x.verify(x.publicKey)).toBe(true); // signed by its own key
    expect(x.checkPrivateKey(createPrivateKey(key))).toBe(true);
    expect(new Date(x.validTo).getUTCFullYear()).toBe(2036);
    expect(x.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(key).toContain("BEGIN PRIVATE KEY");
  });

  it("is different every time", () => {
    expect(selfSignedCertificate("a").cert).not.toBe(selfSignedCertificate("a").cert);
  });
});
