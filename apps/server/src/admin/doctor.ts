import { readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { isIP } from "node:net";
import { freemem, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { connect } from "node:tls";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { upgradeCommand } from "@onenomad/schema/entities/update";
import { hostReady, REQUIRED_HOST_LEVEL } from "../projects/host-level.ts";
import type { DoctorCheck, DoctorReport } from "@onenomad/schema/entities/doctor";
import { garageState } from "../docker/garage.ts";
import { docker } from "../docker/client.ts";
import type { Db } from "../db/client.ts";
import { backup, backupSetting, bucket, service } from "../db/schema.ts";
import { BUILDER_TAG } from "../build/railpack.ts";
import { listDomainRoutes, listRoutes } from "../proxy/caddy.ts";
import { STALE_MS } from "../backups/run.ts";

// `camp server doctor` and `camp-admin doctor` (F26): what is wrong or about to be, each check with a status, what was found and what to do.
// The checks are plain functions of what the probes found, so the thresholds are tested without a server; `realProbes` asks the real one.

/** Free space on the data folder: under this share of the disk is a warning, under the second a failure (a full disk stops every build and backup). */
export const DISK_WARN_FREE = 0.15;
export const DISK_FAIL_FREE = 0.05;
/** Available memory, as a share of the machine's. */
export const MEMORY_WARN_FREE = 0.1;
export const MEMORY_FAIL_FREE = 0.03;
/** Days a certificate has left: Caddy renews at 30, so fewer means a renewal is failing. */
export const CERT_WARN_DAYS = 14;
export const CERT_FAIL_DAYS = 3;
/** The daily backup runs every 24 hours: a latest one older than this missed a day. */
export const BACKUP_WARN_HOURS = 26;
/** At most this many names are asked about (each is one TLS handshake). */
const CERT_NAMES_MAX = 25;

/** The checks, in the order the report has them. */
export const doctorCheckNames = ["disk", "memory", "docker", "builder_image", "certificates", "backup", "off_server", "version", "migrations", "services", "storage", "compose", "host"] as const;

export interface CertFinding { name: string; own: boolean; expires: Date | null }
export interface BackupFinding { status: string; startedAt: Date; finishedAt: Date | null; error: string | null }
export interface OffServerFinding { configured: boolean; last: { status: string; error: string | null; at: Date } | null }

export interface DoctorProbes {
  version: string;
  now: Date;
  disk(): Promise<{ free: number; total: number }>;
  memory(): { available: number; total: number };
  docker(): Promise<string>;
  builderImage(): Promise<boolean>;
  /** null: this server answers on plain http, so it has no certificates. */
  certificates(): Promise<CertFinding[] | null>;
  backup(): Promise<BackupFinding | null>;
  offServer(): Promise<OffServerFinding>;
  pendingMigrations(): Promise<number>;
  services(): Promise<{ name: string; status: string; reason: string | null }[]>;
  /** none: no bucket was made, so there is no object storage to check. */
  storage(): Promise<"none" | "running" | "stopped" | "missing">;
  /** The services (postgres, caddy) whose container is not what the install's compose.yml defines. null: not known from here; only the host can see that file (`camp-admin doctor` passes what it found). */
  composeDrift(): string[] | null;
  /** CAMP_HOST_LEVEL: how far the installer set up the host. */
  hostLevel: number;
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;
const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`;
const ago = (from: Date, to: Date): string => {
  const h = (to.getTime() - from.getTime()) / 3_600_000;
  return h < 1 ? `${Math.max(0, Math.round(h * 60))} minutes ago` : h < 48 ? `${Math.round(h)} hours ago` : `${Math.round(h / 24)} days ago`;
};
const make = (name: string, status: DoctorCheck["status"], message: string, fix: string | null = null): DoctorCheck => ({ name, status, message, fix: status === "ok" ? null : fix });
const why = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
const cmd = brand.cliCommand;

/** Share-based check: `free` as a share of `total`, warn under `warn`, fail under `fail`. */
function byShare(name: string, what: string, free: number, total: number, warn: number, fail: number, fix: string): DoctorCheck {
  const share = total > 0 ? free / total : 0;
  const message = `${gb(free)} of ${gb(total)} ${what} free (${pct(share)}).`;
  return make(name, share < fail ? "fail" : share < warn ? "warn" : "ok", message, fix);
}

/** Runs one check; a probe that throws is a failed check that says why (the doctor itself never throws). */
async function guarded(name: string, fix: string, run: () => Promise<DoctorCheck> | DoctorCheck): Promise<DoctorCheck> {
  try { return await run(); } catch (e) { return make(name, "fail", `Could not check this: ${why(e)}`, fix); }
}

export async function runChecks(p: DoctorProbes): Promise<DoctorReport> {
  const checks = await Promise.all([
    guarded("disk", "Check the data folder's disk with `df -h`.", async () => {
      const d = await p.disk();
      return byShare("disk", "on the data folder's disk", d.free, d.total, DISK_WARN_FREE, DISK_FAIL_FREE,
        `Free space: delete apps, previews and old backups you no longer need (\`${cmd} backups list\`), run \`docker image prune\` on the server, or move the data to a bigger disk.`);
    }),
    guarded("memory", "Check memory with `free -m` on the server.", () => {
      const m = p.memory();
      return byShare("memory", "of memory", m.available, m.total, MEMORY_WARN_FREE, MEMORY_FAIL_FREE,
        "Stop apps or databases that are not needed, or give the server more memory. Builds and apps are killed when it runs out.");
    }),
    guarded("docker", "Start Docker (`systemctl start docker`) and check that the server's container can reach /var/run/docker.sock.", async () =>
      make("docker", "ok", `Docker answers (version ${await p.docker()}).`)),
    guarded("builder_image", "Check that Docker answers (the check above).", async () =>
      (await p.builderImage()) ? make("builder_image", "ok", `The automatic builder image (${BUILDER_TAG}) is on this server.`)
        : make("builder_image", "fail", `The automatic builder image (${BUILDER_TAG}) is missing, so apps without a Dockerfile cannot be built.`, "Run the installer again: it prepares the image once (it downloads from Docker Hub, ghcr.io and GitHub) and is safe to repeat.")),
    guarded("certificates", "Look at Caddy's log: `docker logs <name>-caddy 2>&1 | grep -i -E \"obtain|acme|error\" | tail -n 20`.", async () => certificateCheck(await p.certificates())),
    guarded("backup", `Run \`${cmd} backups run platform\`, then \`${cmd} backups list\`.`, async () => backupCheck(await p.backup(), p.now)),
    guarded("off_server", `Check the target with \`${cmd} backups settings\`, then \`${cmd} backups run platform\`.`, async () => offServerCheck(await p.offServer(), p.now)),
    guarded("version", "Read the server's log.", () => make("version", "ok", `This server is version ${p.version}.`)),
    guarded("migrations", "Restart the server: it applies the database changes when it starts. If it does not start, read `docker logs <name>-server`.", async () => {
      const n = await p.pendingMigrations();
      return n === 0 ? make("migrations", "ok", "No database change is waiting: every migration has been applied.")
        : make("migrations", "fail", `${n} database change${n === 1 ? " is" : "s are"} not applied.`, "Restart the server: it applies them when it starts. If it does not start, read `docker logs <name>-server`.");
    }),
    guarded("services", `Look at them with \`${cmd} db list\`.`, async () => servicesCheck(await p.services())),
    guarded("storage", "Start Garage again: use a bucket (the server starts it), or `docker start nd-garage`.", async () => {
      const s = await p.storage();
      return s === "none" ? make("storage", "ok", "No bucket was made, so there is no object storage to check.")
        : s === "running" ? make("storage", "ok", "The object storage (Garage) is running.")
          : make("storage", "fail", s === "stopped" ? "The object storage (Garage) is stopped, so buckets do not answer." : "The object storage (Garage) container is missing, though buckets exist.",
            "Restart the server: it starts the object storage and checks it. If that does not help, read `docker logs nd-garage`.");
    }),
    guarded("compose", "Run `camp-admin doctor` on the server.", () => composeCheck(p.composeDrift(), p.version)),
    guarded("host", "Read the server's log.", () => hostCheck(p.hostLevel, p.version)),
  ]);
  return { ok: !checks.some((c) => c.status === "fail"), version: p.version, checkedAt: p.now.toISOString(), checks };
}

export function hostCheck(level: number, version: string): DoctorCheck {
  if (hostReady(level)) return make("host", "ok", "The host was set up by an installer as new as this server needs.");
  return make("host", "warn", `The host was set up by an older installer (level ${level}, this server needs ${REQUIRED_HOST_LEVEL}), so apps stay on the shared network and the newer host rules are missing.`,
    `Run \`${upgradeCommand(version)}\` on the server. An update from the dashboard does this by itself when the server has an updater.`);
}

export function composeCheck(drift: string[] | null, version: string): DoctorCheck {
  if (drift === null) return make("compose", "ok", "Whether compose.yml matches the running containers is checked by `camp-admin doctor` on the server, which can see that file.");
  if (drift.length === 0) return make("compose", "ok", "Postgres and Caddy run what compose.yml defines.");
  const names = drift.join(" and ");
  return make("compose", "warn", `${names} ${drift.length === 1 ? "runs" : "run"} an older definition than compose.yml (a release changed it and the upgrade that brought it did not apply it, or the file was edited).`,
    `Apply it with \`camp-admin upgrade --version ${version}\` (add \`--build-from <checkout>\` when this server was installed from a checkout): it saves the database first, recreates only ${names} and the server, and puts the old file and containers back if anything fails. Apps keep answering, except for the seconds Caddy takes to restart.`);
}

export function certificateCheck(found: CertFinding[] | null): DoctorCheck {
  if (found === null) return make("certificates", "ok", "This server answers on plain http, so it has no certificates to renew.");
  if (found.length === 0) return make("certificates", "ok", "No names to check yet.");
  const bad = found.map((f) => {
    const days = f.expires ? Math.floor((f.expires.getTime() - Date.now()) / 86_400_000) : null;
    const status: DoctorCheck["status"] = days === null ? (f.own ? "fail" : "warn") : days < CERT_FAIL_DAYS ? "fail" : days < CERT_WARN_DAYS ? "warn" : "ok";
    return { f, days, status };
  });
  const worst = bad.some((b) => b.status === "fail") ? "fail" : bad.some((b) => b.status === "warn") ? "warn" : "ok";
  const soonest = bad.filter((b) => b.days !== null).sort((a, b) => a.days! - b.days!)[0];
  if (worst === "ok") return make("certificates", "ok", `${found.length} name${found.length === 1 ? "" : "s"} with a certificate; the soonest to expire is ${soonest!.f.name} in ${soonest!.days} days.`);
  const lines = bad.filter((b) => b.status !== "ok").map((b) => (b.days === null ? `${b.f.name}: no certificate yet` : `${b.f.name}: ${b.days} days left`));
  return make("certificates", worst, `${lines.length} of ${found.length} names need attention: ${lines.slice(0, 5).join("; ")}${lines.length > 5 ? "; ..." : ""}.`,
    "Caddy renews a certificate 30 days before it expires, so a short time left means the renewal is failing. Check that ports 80 and 443 reach this server from the internet and that the name still points here; Caddy's log says why: `docker logs <name>-caddy 2>&1 | grep -i -E \"obtain|acme|error\" | tail -n 20`. A name with no certificate yet may only be new (the authority limits how many it issues).");
}

export function backupCheck(latest: BackupFinding | null, now: Date): DoctorCheck {
  const fix = `Run \`${cmd} backups run platform\`, then \`${cmd} backups list\`. The daily time is in \`${cmd} backups settings\`.`;
  if (!latest) return make("backup", "warn", "The platform's database has never been backed up.", fix);
  if (latest.status === "running") return now.getTime() - latest.startedAt.getTime() > STALE_MS ? make("backup", "fail", "The latest backup has been running for hours and is stuck.", fix) : make("backup", "ok", "A backup is running now.");
  if (latest.status === "failed") return make("backup", "fail", `The latest backup failed${latest.error ? `: ${latest.error}` : "."}`, fix);
  const at = latest.finishedAt ?? latest.startedAt;
  const hours = (now.getTime() - at.getTime()) / 3_600_000;
  return hours > BACKUP_WARN_HOURS ? make("backup", "warn", `The latest backup succeeded ${ago(at, now)}; one should run every day.`, fix) : make("backup", "ok", `The latest backup succeeded ${ago(at, now)}.`);
}

export function offServerCheck(o: OffServerFinding, now: Date): DoctorCheck {
  if (!o.configured) return make("off_server", "ok", "No off-server copy is set up, so backups are only on this server's disk.");
  if (!o.last) return make("off_server", "ok", "An off-server copy is set up; no backup has run yet.");
  if (o.last.status === "failed") return make("off_server", "fail", `The latest copy off the server failed${o.last.error ? `: ${o.last.error}` : "."}`, `Test the target with \`${cmd} backups settings --test\`, fix the address or keys, then \`${cmd} backups run platform\`. The local backup is kept meanwhile.`);
  return o.last.status === "uploaded" ? make("off_server", "ok", `The latest backup was copied off the server ${ago(o.last.at, now)}.`) : make("off_server", "warn", "The latest backup was not copied off the server: no target was set when it ran.", `Run \`${cmd} backups run platform\` to make one that is copied.`);
}

export function servicesCheck(list: { name: string; status: string; reason: string | null }[]): DoctorCheck {
  if (list.length === 0) return make("services", "ok", "No databases have been made.");
  const failed = list.filter((s) => s.status === "failed");
  const other = list.filter((s) => !["running", "failed"].includes(s.status));
  if (failed.length) return make("services", "fail", `${failed.length} of ${list.length} databases failed: ${failed.slice(0, 3).map((s) => `${s.name}${s.reason ? ` (${s.reason})` : ""}`).join("; ")}.`, `Read the reason, then restart it with \`${cmd} db restart <database> --project <project>\`.`);
  if (other.length) return make("services", "warn", `${other.length} of ${list.length} databases are not running: ${other.slice(0, 3).map((s) => `${s.name} is ${s.status}`).join("; ")}.`, `If it was not stopped on purpose, restart it with \`${cmd} db restart <database> --project <project>\`.`);
  return make("services", "ok", `All ${list.length} database${list.length === 1 ? "" : "s"} are running.`);
}

// ---- the real probes ----

export interface DoctorEnv {
  db: Db;
  organisationId: string;
  dataDir: string;
  publicBaseUrl: string;
  caddyAdminUrl: string;
  /** Where Caddy's HTTPS listener is reached from here; null on plain http. */
  caddyHttpsUrl: string | null;
  garageSuffix?: string | undefined;
  version: string;
  hostLevel?: number | undefined;
  clock?: () => Date;
}

/** The certificate Caddy presents for `host`, as a visitor asks for it (no trust check: only the dates are read). Null when it presents none. */
export function certificateExpiry(httpsUrl: string, host: string, timeoutMs = 3000): Promise<Date | null> {
  const u = new URL(httpsUrl);
  return new Promise((resolve) => {
    const socket = connect({ host: u.hostname, port: Number(u.port || 443), ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      resolve(cert && cert.valid_to ? new Date(cert.valid_to) : null);
      socket.destroy();
    });
    socket.once("error", () => resolve(null));
    socket.once("timeout", () => { socket.destroy(); resolve(null); });
  });
}

/** How many migrations the folder has that the database has not recorded (drizzle applies those newer than the newest it recorded). */
async function pendingMigrations(db: Db): Promise<number> {
  const journal = JSON.parse(readFileSync(fileURLToPath(new URL("../db/migrations/meta/_journal.json", import.meta.url)), "utf8")) as { entries: { when: number }[] };
  const res = await db.execute(sql`select max(created_at)::text as last from drizzle.__drizzle_migrations`).catch(() => null);
  const last = res ? Number((res.rows[0] as { last: string | null } | undefined)?.last ?? -1) : -1;
  return journal.entries.filter((e) => e.when > last).length;
}

export function realProbes(env: DoctorEnv): DoctorProbes {
  const now = (env.clock ?? (() => new Date()))();
  const org = env.organisationId;
  const caddy = { adminUrl: env.caddyAdminUrl };
  return {
    version: env.version,
    now,
    disk: async () => { const s = await statfs(env.dataDir); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; },
    memory: () => ({ available: freemem(), total: totalmem() }),
    docker: async () => String(((await docker().version()) as { Version?: string }).Version ?? "unknown"),
    builderImage: async () => { try { await docker().getImage(BUILDER_TAG).inspect(); return true; } catch { return false; } },
    certificates: async () => {
      if (!env.caddyHttpsUrl) return null;
      const own = new URL(env.publicBaseUrl);
      const names = [...new Set([...(own.protocol === "https:" ? [own.hostname] : []), ...[...await listRoutes(caddy), ...await listDomainRoutes(caddy)].map((r) => r.hostname)])].slice(0, CERT_NAMES_MAX);
      // Plain-http names have no route-level certificate to read; asking Caddy tells which have one.
      return Promise.all(names.map(async (name) => ({ name, own: name === own.hostname, expires: await certificateExpiry(env.caddyHttpsUrl!, name) })));
    },
    backup: async () => {
      const [r] = await env.db.select().from(backup).where(and(eq(backup.organisationId, org), eq(backup.kind, "platform"))).orderBy(desc(backup.startedAt)).limit(1);
      return r ? { status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, error: r.error } : null;
    },
    offServer: async () => {
      const [s] = await env.db.select({ endpoint: backupSetting.s3Endpoint, bucket: backupSetting.s3Bucket }).from(backupSetting).where(eq(backupSetting.organisationId, org));
      const configured = !!(s?.endpoint && s.bucket);
      const [r] = await env.db.select().from(backup).where(and(eq(backup.organisationId, org), eq(backup.kind, "platform"), ne(backup.status, "running"))).orderBy(desc(backup.startedAt)).limit(1);
      return { configured, last: r && configured && r.status === "succeeded" ? { status: r.remoteStatus, error: r.remoteError, at: r.finishedAt ?? r.startedAt } : null };
    },
    pendingMigrations: () => pendingMigrations(env.db),
    hostLevel: env.hostLevel ?? 1,
    composeDrift: () => { const v = process.env[`${brand.envPrefix}COMPOSE_DRIFT`]; return v === undefined ? null : v.split(/\s+/).filter(Boolean); },
    services: async () => (await env.db.select({ name: service.name, status: service.status, reason: service.statusReason }).from(service).where(eq(service.organisationId, org))),
    storage: async () => {
      const [b] = await env.db.select({ id: bucket.id }).from(bucket).where(eq(bucket.organisationId, org)).limit(1);
      if (!b) return "none";
      const s = await garageState(env.garageSuffix);
      return !s ? "missing" : s.running ? "running" : "stopped";
    },
  };
}
