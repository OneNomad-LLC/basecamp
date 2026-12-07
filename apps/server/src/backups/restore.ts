import { existsSync, writeFileSync } from "node:fs";
import { cp, copyFile, mkdir, readdir, readFile, rename, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { and, eq, inArray, ne } from "drizzle-orm";
import { deploymentStepNames as stepNames } from "@onenomad/schema/entities/deployment";
import { idPrefixes, isId, newId } from "@onenomad/schema/ids";
import { recordAudit, serverOrigin } from "../audit.ts";
import { getSetupStatus, serverRecordFor } from "../auth/setup.ts";
import { enqueueBuild } from "../build/build.job.ts";
import { uploadPath } from "../build/upload.ts";
import { restoreGarage } from "../buckets/backup.ts";
import { ensureGarage } from "../buckets/garage.ts";
import type { Db } from "../db/client.ts";
import { app, backup, deployment, domain, environment, job, project, server, service, user, bucket } from "../db/schema.ts";
import { serviceNetworkName } from "../docker/services.ts";
import { deployFromGit } from "../github/source.ts";
import type { Deps } from "../http/deps.ts";
import { readCredentials } from "../services/env.ts";
import { postgresImage } from "../services/postgres.ts";
import { provisionService } from "../services/provision.job.ts";
import { parseDatabaseUrl, restorePlatform, restoreService } from "./dump.ts";
import { keyCheck } from "./keyfile.ts";
import { clearRestoring, setRestoring } from "./maintenance.ts";
import { pullMirror, type SourcesManifest } from "./mirror.ts";
import { keyOf, s3GetBuffer, s3GetToFile, s3List, type S3Target } from "./s3.ts";

// Bringing a whole server back from a backup set (task 6.6, F19): what `camp-admin restore` does, in the order that makes each step able to use the one before.
//   1 the set is found (a folder as the backups are written, or the off-server copy fetched into one), and the key is checked against the platform backup's tag
//   2 the server is told to stop serving (maintenance.ts)
//   3 the platform database is replaced by the newest platform dump (one transaction: a failure changes nothing)
//   4 the key file is installed; jobs the old server left are dropped; deployments it left half done are failed
//   5 every service's container is made again from its row, and each Postgres service gets its newest dump
//   6 the object storage is put back from its mirror and started
//   7 uploaded sources are put back in the uploads folder; every app that was live is queued to be built and started again (from its source, or from its Git commit)
// It queues the builds and does not wait for them: the worker that runs them is the server's, which has to be started again first to hold the restored key.
// Nothing here is silent: what it could not do is in `needsPerson`.

export interface Manifest {
  id: string; kind: string; target: string; serviceId?: string; serviceSlug?: string; projectSlug?: string /* older backups only */; sourceVersion?: string | null;
  finishedAt: string; sizeBytes: number; file: string; keyCheck?: string; serverVersion?: string;
}
export interface Picked { manifest: Manifest; file: string }
export interface BackupSet { platform: Picked | null; services: Picked[]; hasBuckets: boolean; hasSources: boolean }

/** The newest platform backup and, for each service, its newest, by finish time. */
export function newestOf(all: Manifest[]): { platform: Manifest | null; services: Manifest[] } {
  const byNew = [...all].sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  const seen = new Set<string>();
  const services = byNew.filter((m) => m.kind === "service" && m.serviceId && !seen.has(m.serviceId) && !!seen.add(m.serviceId));
  return { platform: byNew.find((m) => m.kind === "platform") ?? null, services };
}

/** Whether a manifest names its backup the way run.ts writes one: a backup id, and `<id>.dump` as the file. Both become file names here, so a manifest that says anything else (a path out of the folder, say) is not used. */
const ownNames = (m: Manifest): boolean => isId(m.id, idPrefixes.backup) && m.file === `${m.id}.dump`;

async function manifestsIn(dir: string, kind: string): Promise<Manifest[]> {
  const out: Manifest[] = [];
  if (!existsSync(join(dir, kind))) return out;
  for (const f of await readdir(join(dir, kind))) {
    if (!f.endsWith(".json")) continue;
    try {
      const m = JSON.parse(await readFile(join(dir, kind, f), "utf8")) as Manifest;
      if (!ownNames(m)) continue;
      // The dump must be whole: a copy that stopped half way has another size than its manifest says.
      const size = await stat(join(dir, kind, m.file)).then((s) => s.size, () => -1);
      if (m.kind === kind && size === m.sizeBytes && Number.isFinite(Date.parse(m.finishedAt))) out.push(m);
    } catch { /* not a manifest of ours */ }
  }
  return out;
}

/** What a folder holds, as `<dir>/{platform,service,buckets,sources}` the way the daily backup writes them. Only whole dumps count. */
export async function selectSet(dir: string): Promise<BackupSet> {
  const n = newestOf([...await manifestsIn(dir, "platform"), ...await manifestsIn(dir, "service")]);
  const pick = (m: Manifest): Picked => ({ manifest: m, file: join(dir, m.kind, m.file) });
  return {
    platform: n.platform ? pick(n.platform) : null, services: n.services.map(pick),
    hasBuckets: existsSync(join(dir, "buckets", "meta", "db.lmdb", "data.mdb")) && existsSync(join(dir, "buckets", "meta", "node_key")),
    hasSources: existsSync(join(dir, "sources", "sources.json")),
  };
}

/** `s3://bucket/some/prefix` as a target's bucket and prefix. */
export function parseS3Uri(uri: string): { bucket: string; prefix: string } {
  const m = /^s3:\/\/([^/\s]+)\/?(.*)$/.exec(uri);
  if (!m) throw new Error(`"${uri}" is not an s3:// address: use s3://<bucket>/<prefix>.`);
  return { bucket: m[1]!, prefix: m[2]!.replace(/^\/+|\/+$/g, "") };
}

/** Downloads the newest backup of each target, and the two mirrors, from the off-server copy into `into` (laid out as the daily backup writes them). */
export async function fetchSet(t: S3Target, into: string, log: (line: string) => void): Promise<void> {
  const manifests: Manifest[] = [];
  for (const kind of ["platform", "service"]) {
    for (const key of await s3List(t, keyOf(t, `${kind}/`))) {
      if (!key.endsWith(".json")) continue;
      const body = await s3GetBuffer(t, key);
      try { const m = JSON.parse(body?.toString("utf8") ?? "") as Manifest; if (m.kind === kind && ownNames(m)) manifests.push(m); } catch { /* skip what is not a manifest */ }
    }
  }
  const n = newestOf(manifests);
  if (!n.platform) throw new Error("The off-server copy has no platform backup under that address. Check the bucket, the prefix and the keys.");
  for (const m of [n.platform, ...n.services]) {
    await mkdir(join(into, m.kind), { recursive: true });
    log(`  fetching ${m.target} (${m.finishedAt}, ${m.sizeBytes} bytes)`);
    if (!(await s3GetToFile(t, keyOf(t, `${m.kind}/${m.file}`), join(into, m.kind, m.file)))) throw new Error(`The copy lists ${m.kind}/${m.file} but the bucket does not have it.`);
    await s3GetToFile(t, keyOf(t, `${m.kind}/${m.id}.json`), join(into, m.kind, `${m.id}.json`));
  }
  for (const kind of ["buckets", "sources"]) {
    log(`  fetching the ${kind} copy`);
    await pullMirror(t, kind, join(into, kind));
  }
}

export interface RestoreEnv {
  db: Db;
  databaseUrl: string;
  dataDir: string;
  keyFile: string;
  appsNetwork: string;
  garageSuffix?: string;
  publicBaseUrl: string;
  serverIp?: string | null;
  appsDomain?: string | null;
  githubWebUrl?: string;
  githubApiUrl?: string;
  /** This server's version: a backup of another version is restored with a warning (the database layout may differ). */
  version?: string;
}
export type RestoreSource = { dir: string } | { s3: S3Target };
export interface RestoreInput { source: RestoreSource; key: Buffer; force: boolean }

export interface RestoreReport {
  platform: { backupId: string; finishedAt: string; serverVersion: string | null } | null;
  services: { service: string; kind: string; status: string; data: "restored" | "empty" | "not backed up" | "failed" }[];
  buckets: "restored" | "none" | "missing";
  sourcesRestored: number;
  apps: { app: string; how: "queued from uploaded source" | "queued from git" | "not queued"; note?: string }[];
  /** What the command could not do itself. */
  needsPerson: string[];
  warnings: string[];
}

/** The command refused before it changed anything. */
export class RestoreRefused extends Error {}

const noSignal = new AbortController().signal;

export async function restoreServer(env: RestoreEnv, input: RestoreInput, log: (line: string) => void = () => {}): Promise<RestoreReport> {
  const { db, dataDir } = env;
  const report: RestoreReport = { platform: null, services: [], buckets: "none", sourcesRestored: 0, apps: [], needsPerson: [], warnings: [] };

  const [anyProject] = await db.select({ id: project.id }).from(project).limit(1);
  if (!(await getSetupStatus(db)).needed || anyProject) {
    if (!input.force) throw new RestoreRefused("This server is not new: setup is complete or it already has projects. A restore replaces everything on it with the backup.");
    report.warnings.push("--force: this server's own data (projects, apps, services, buckets) was replaced. Containers it was running for those are not removed.");
    log("WARNING: --force given. Everything this server holds now is replaced by the backup.");
  }

  const backups = join(dataDir, "backups");
  await mkdir(backups, { recursive: true, mode: 0o700 });
  if ("s3" in input.source) { log("Fetching the backup set from the off-server copy ..."); await fetchSet(input.source.s3, backups, log); }
  else if (resolve(input.source.dir) !== resolve(backups)) {
    if (!existsSync(input.source.dir)) throw new RestoreRefused(`There is no folder ${input.source.dir} inside the server container. Copy the backup set into the server's data folder first (see the guide).`);
    log(`Copying the backup set from ${input.source.dir} into ${backups} ...`);
    await cp(input.source.dir, backups, { recursive: true, force: false, errorOnExist: false });
  }
  const set = await selectSet(backups);
  if (!set.platform) throw new RestoreRefused(`There is no whole platform backup in ${backups}/platform (a .dump with its .json). Look for the folder that holds platform/, service/ and buckets/.`);
  const m = set.platform.manifest;
  report.platform = { backupId: m.id, finishedAt: m.finishedAt, serverVersion: m.serverVersion ?? null };
  if (m.keyCheck && m.keyCheck !== keyCheck(input.key)) throw new RestoreRefused("This key file is not the one the backup was made with: its stored secrets would stay unreadable. Nothing was changed. Find the key file of the old server (the copy you exported, or the encrypted copy and its passphrase).");
  if (!m.keyCheck) report.warnings.push("This backup carries no tag of its key, so the key could not be checked before the restore.");
  if (env.version && m.serverVersion && m.serverVersion !== env.version) {
    const said = `The backup is from server version ${m.serverVersion}; this server is ${env.version}. Install the same version as the old server before restoring: the restored database carries the old version's layout, and a different version may not start on it.`;
    if (!input.force) throw new RestoreRefused(said);
    report.warnings.push(said);
  }

  const [old] = await db.select({ address: server.address }).from(server).limit(1);
  setRestoring(dataDir);
  let changed = false;
  try {
    log(`Restoring the platform database from ${m.id} (${m.finishedAt}) ...`);
    await restorePlatform(parseDatabaseUrl(env.databaseUrl), set.platform.file);
    changed = true;

    const key = input.key;
    if (existsSync(env.keyFile)) await rename(env.keyFile, `${env.keyFile}.before-restore-${Date.now()}`);
    writeFileSync(env.keyFile, key, { mode: 0o600, flag: "wx" });
    log(`Installed the key file at ${env.keyFile}.`);

    const now = new Date();
    await db.delete(job).where(inArray(job.status, ["queued", "running"]));
    await db.update(deployment).set({ status: "failed", finishedAt: now }).where(inArray(deployment.status, ["queued", "building", "starting", "checking"]));

    // A backup the old server was still taking when the dump was made (the platform backup's own row is one: the dump holds it as `running`) is not running here.
    // Left as it is, `backups run` would hand that row back for the next hour and start nothing (found by e2e/phase-6.test.ts).
    await db.update(backup).set({ status: "succeeded", finishedAt: new Date(m.finishedAt) }).where(and(eq(backup.id, m.id), eq(backup.status, "running")));
    await db.update(backup).set({ status: "failed", finishedAt: now, error: "Interrupted: the server it ran on was restored from a backup." }).where(eq(backup.status, "running"));

    const [owner] = await db.select().from(user).where(eq(user.isOwner, true)).limit(1);
    if (!owner) throw new Error("The restored database has no owner account.");

    await restoreServices(env, set, key, report, log);
    await restoreBuckets(env, set, key, report, log);
    await restoreSources(env, report, log);
    await queueApps(env, key, serverOrigin(owner.organisationId, owner.id), owner.id, report, log);

    // Rows for backup files this server does not have (older ones the set did not carry) would point at nothing.
    for (const b of await db.select().from(backup).where(inArray(backup.kind, ["platform", "service"]))) {
      if (b.localPath && !existsSync(join(dataDir, b.localPath))) await db.delete(backup).where(eq(backup.id, b.id));
    }

    const record = serverRecordFor(env);
    if (old && old.address !== record.address) report.needsPerson.push(`The old server's address was ${old.address}; this one is ${record.address}. Point the DNS names of your domains at ${record.address}.`);
    const domains = await db.select({ hostname: domain.hostname }).from(domain);
    if (domains.length) report.needsPerson.push(`Custom domains (${domains.map((d) => d.hostname).join(", ")}) must point at this server (${record.address}); certificates are made once they do.`);
    if (report.apps.some((a) => a.how === "queued from git")) report.needsPerson.push("If this server's public address is not the old one, change the GitHub App's webhook URL and callback URL to the new address (its settings page on GitHub). If it is the same, nothing changes.");
    await recordAudit(db, { by: serverOrigin(owner.organisationId, owner.id), action: "server.restore", target: { type: "server", id: "this" }, organisationId: owner.organisationId, detail: { backupId: m.id, services: report.services.length, apps: report.apps.length } });
  } catch (e) {
    if (!changed) clearRestoring(dataDir); // nothing was replaced: the server may serve again
    else report.warnings.push("The restore stopped part way and the platform database is already replaced: fix what the error says, then run it again with --force.");
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { report });
  }
  return report;
}

async function restoreServices(env: RestoreEnv, set: BackupSet, key: Buffer, report: RestoreReport, log: (line: string) => void): Promise<void> {
  const { db } = env;
  const rows = await db.select().from(service).where(ne(service.status, "deleting"));
  for (const s of rows) {
    log(`Making the ${s.kind} service ${s.slug} again ...`);
    await db.update(service).set({ status: "creating", statusReason: null }).where(eq(service.id, s.id));
    await provisionService({ db, key }, s.id, noSignal);
    const [now] = await db.select({ status: service.status, reason: service.statusReason }).from(service).where(eq(service.id, s.id));
    const out: RestoreReport["services"][number] = { service: s.slug, kind: s.kind, status: now?.status ?? "failed", data: "not backed up" };
    report.services.push(out);
    if (now?.status !== "running") { out.data = "failed"; report.needsPerson.push(`The service ${s.slug} did not start: ${now?.reason ?? "unknown reason"}`); continue; }
    if (s.kind !== "postgres") { out.data = "empty"; report.needsPerson.push(`${s.slug} (${s.kind}) is running but empty: its data is not part of a backup.`); continue; }
    const dump = set.services.find((p) => p.manifest.serviceId === s.id);
    if (!dump) { out.data = "empty"; report.needsPerson.push(`There is no backup of ${s.slug} in the set: its database is running but empty.`); continue; }
    const c = readCredentials(s.credentials, key);
    try {
      await restoreService({ image: postgresImage(s.version, s.extensions), network: serviceNetworkName(s.id), host: s.slug, user: c.user!, password: c.password!, database: c.database! }, dump.file);
      out.data = "restored";
    } catch (e) {
      out.data = "failed";
      report.needsPerson.push(`The data of ${s.slug} could not be restored: ${e instanceof Error ? e.message : String(e)} Restore it with \`camp db restore\` once the server is back.`);
    }
  }
}

async function restoreBuckets(env: RestoreEnv, set: BackupSet, key: Buffer, report: RestoreReport, log: (line: string) => void): Promise<void> {
  const [any] = await env.db.select({ id: bucket.id }).from(bucket).limit(1);
  if (!any) return;
  if (!set.hasBuckets) { report.buckets = "missing"; report.needsPerson.push("The server has buckets but the backup set has no copy of their data (no buckets/ folder). Their objects are lost; the buckets themselves are not recreated."); return; }
  log("Putting the object storage back ...");
  const suffix = env.garageSuffix ? { suffix: env.garageSuffix } : {};
  await restoreGarage(join(env.dataDir, "backups", "buckets"), suffix);
  await ensureGarage({ key, config: { appsNetwork: env.appsNetwork, ...(env.garageSuffix ? { garageSuffix: env.garageSuffix } : {}) } });
  report.buckets = "restored";
}

async function restoreSources(env: RestoreEnv, report: RestoreReport, log: (line: string) => void): Promise<void> {
  const dir = join(env.dataDir, "backups", "sources");
  if (!existsSync(join(dir, "sources.json"))) return;
  const manifest = JSON.parse(await readFile(join(dir, "sources.json"), "utf8")) as SourcesManifest;
  await mkdir(join(env.dataDir, "uploads"), { recursive: true });
  for (const i of manifest.items) {
    const to = uploadPath(env.dataDir, i.uploadId);
    if (!existsSync(to)) await copyFile(join(dir, `${i.uploadId}.tar.gz`), to);
    report.sourcesRestored++;
  }
  for (const s of manifest.skipped) report.needsPerson.push(`The source of ${s.appSlug} was not in the backup (${s.reason}): deploy its folder again.`);
  log(`Put back ${report.sourcesRestored} uploaded source(s).`);
}

/** Every app that was live in production is queued to be built and started again; the live row it had is ended, because nothing runs yet. */
async function queueApps(env: RestoreEnv, key: Buffer, by: ReturnType<typeof serverOrigin>, ownerId: string, report: RestoreReport, log: (line: string) => void): Promise<void> {
  const { db } = env;
  const live = await db.select({ a: app, p: project, e: environment, d: deployment }).from(deployment)
    .innerJoin(environment, eq(environment.id, deployment.environmentId)).innerJoin(app, eq(app.id, deployment.appId)).innerJoin(project, eq(project.id, app.projectId))
    .where(and(eq(deployment.status, "live"), eq(environment.kind, "production")));
  const deps = { db, key, clock: () => new Date(), config: { githubWebUrl: env.githubWebUrl, githubApiUrl: env.githubApiUrl, dataDir: env.dataDir } } as unknown as Deps;
  for (const { a, p, e, d } of live) {
    const name = `${p.slug}/${a.slug}`;
    await db.update(deployment).set({ status: "superseded", finishedAt: new Date() }).where(eq(deployment.id, d.id));
    if (a.source.type === "github" && d.commitSha) {
      try {
        await deployFromGit(deps, { app: a, project: p, environment: e, ref: d.commitSha, by });
        report.apps.push({ app: name, how: "queued from git" });
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        report.apps.push({ app: name, how: "not queued", note: why });
        report.needsPerson.push(`${name} was not queued from GitHub (${why}). Deploy it with \`camp apps sync\` once GitHub access works.`);
      }
    } else if (d.sourceUploadId && existsSync(uploadPath(env.dataDir, d.sourceUploadId))) {
      const id = newId(idPrefixes.deployment);
      await db.transaction(async (tx) => {
        await tx.insert(deployment).values({
          id, organisationId: a.organisationId, appId: a.id, environmentId: e.id, ref: d.sourceUploadId!, sourceUploadId: d.sourceUploadId, status: "queued",
          steps: stepNames.map((n) => ({ name: n, status: "pending" as const, startedAt: null, finishedAt: null })), actorType: "user", actorUserId: ownerId, createdAt: new Date(),
        });
        await enqueueBuild(tx, { id, organisationId: a.organisationId });
      });
      report.apps.push({ app: name, how: "queued from uploaded source" });
    } else {
      report.apps.push({ app: name, how: "not queued", note: "no source in the backup" });
      report.needsPerson.push(`${name} has no source in the backup: deploy its folder again with \`camp deploy\`.`);
    }
  }
  log(`Queued ${report.apps.filter((x) => x.how !== "not queued").length} app(s) to be built again.`);
}

/** The report as the text the command prints. */
export function formatReport(r: RestoreReport): string {
  const l: string[] = [`Restored the platform database from backup ${r.platform?.backupId} (taken ${r.platform?.finishedAt}).`];
  for (const s of r.services) l.push(`  service ${s.service} (${s.kind}): ${s.status}, data ${s.data}`);
  l.push(`  object storage: ${r.buckets}`, `  uploaded sources put back: ${r.sourcesRestored}`);
  for (const a of r.apps) l.push(`  app ${a.app}: ${a.how}${a.note ? ` (${a.note})` : ""}`);
  if (r.warnings.length) l.push("", "Warnings:", ...r.warnings.map((w) => `  - ${w}`));
  if (r.needsPerson.length) l.push("", "Needs a person:", ...r.needsPerson.map((w) => `  - ${w}`));
  return `${l.join("\n")}\n`;
}
