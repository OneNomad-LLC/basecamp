import { and, asc, eq, or, sql } from "drizzle-orm";
import { resolve } from "node:path";
import { brand } from "@onenomad/schema/brand";
import { defaultTokenScopes } from "@onenomad/schema/entities/token";
import { ApiException, apiError, toApiError } from "@onenomad/schema/errors";
import type { ApiError } from "@onenomad/schema/errors";
import { recordAudit, serverOrigin } from "../audit.ts";
import { createSetupLink, ensureOrganisation, getSetupStatus } from "../auth/setup.ts";
import { revokeAllSessionsForUser } from "../auth/sessions.ts";
import { createToken } from "../auth/tokens.ts";
import { clearTwoFactor } from "../auth/two-factor.ts";
import { closeDb, createDb } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { organisation, project, user } from "../db/schema.ts";
import { readSettings, SettingsError } from "../http/env.ts";
import { queueBackups, resolveTargets } from "../backups/run.ts";
import { backup as backupTable } from "../db/schema.ts";
import { keyExport, KEY_EXPORT_WARNING, keyOffsite, restoreCommand } from "./data.ts";
import { doctorText } from "@onenomad/schema/entities/doctor";
import { realProbes, runChecks } from "./doctor.ts";
import { serverVersion } from "../version.ts";

// The server-only admin command. It runs inside the server container (see install/camp-admin), against the
// same database the server uses. Whoever can run it already controls the machine, so it has no sign-in.
// It can print a setup link and create a token with the DEFAULT scopes only; there is no flag for scopes.

export const exitCodes = { ok: 0, internal: 1, usage: 2, setupNotComplete: 3, databaseUnreachable: 4, refused: 5, doctorFailed: 6 } as const;

export interface AdminIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
  /** Everything on standard input (for secrets: the command line is visible to other processes). Defaults to the process's. */
  stdin?: () => Promise<string>;
}

async function readLines(io: AdminIo): Promise<string[]> {
  const text = io.stdin ? await io.stdin() : await new Promise<string>((done) => {
    let s = "";
    if (process.stdin.isTTY) return done("");
    process.stdin.setEncoding("utf8").on("data", (c: string) => { s += c; }).on("end", () => done(s));
  });
  return text.split(/\r?\n/).filter((l, i, all) => l !== "" || i < all.length - 1);
}

const cmd = brand.adminCommand;
const HELP = `Usage: ${cmd} <command> [options]

Server-only admin command for ${brand.productName}. Running it needs access to Docker on the host
(root, or the docker group), which is what keeps it away from everyone else.

Commands:
  setup-link                      Print a fresh one-time setup link for the owner to open.
                                  If setup is already complete, says so and exits 0.
  token create --name <name>      Create an API token for the owner, with the default scopes only
        [--project <id|slug>]...    (${defaultTokenScopes.join(", ")}). The secret is printed once.
        [--expires <ISO date>]      Fails with exit code 3 until the owner has finished setup.
  user reset-two-factor <email>   Turn off that person's two-factor sign-in (the owner too) and end their browser sessions. Their tokens
                                  keep working. For someone who lost their authenticator app and recovery codes. Prints a warning.
  status                          Whether setup is complete, the public base URL, database reachability.
  backup                          Take a backup of the platform's database now and wait for it (what an upgrade does first). Prints where the file is.
  doctor                          Check the server's health (disk, memory, Docker, certificates, backups, version, migrations, services). Exit code 6 when
                                  any check failed. Works with the database down: the checks that need it say so.
  key export [--out <path>]       Print the install key (base64) so you can keep it OFF this server, or write it to a new file (mode 600).
                                  A backup never holds this key and cannot be restored without it.
  key offsite enable|disable      Also keep a copy of the key in the off-server backup, locked with a passphrase read from
        --passphrase-stdin          standard input (one line, at least 12 characters). Off by default. Read the warning it prints.
  restore --from <folder|s3://bucket/prefix>
        --key-file <path>         Bring a NEW server back from a backup set. Refuses unless setup is not done and there are no
        [--passphrase-stdin]        projects; --force overrides that and REPLACES everything on this server.
        [--s3-endpoint <url>]       The key: the file from \`key export\` (or the locked copy with --passphrase-stdin).
        [--s3-region <region>]      s3://: also --s3-endpoint and --s3-access-key-id; the secret key is the first line on standard input,
        [--s3-access-key-id <id>]     then (with --passphrase-stdin) the passphrase on the next line.
        [--force]                   \`${cmd}\` restarts the server when this finishes.

Options:
  --json        Print exactly one JSON object on stdout; errors go to stderr as JSON.
  -h, --help    Show this help.

Exit codes:
  0  success (including "setup is already complete" for setup-link)
  1  unexpected error
  2  bad usage, or the server's environment is incomplete
  3  setup is not complete: open the setup link first (token create)
  4  cannot reach the database
  5  refused (for example an unknown project, or a date in the past; a backup that failed)
  6  doctor: at least one check failed
`;

class Usage extends Error {}

interface Parsed { words: string[]; flags: Map<string, string[]>; json: boolean; help: boolean }

const valueFlags = new Set(["name", "project", "expires", "out", "from", "key-file", "s3-endpoint", "s3-region", "s3-access-key-id"]);
const switchFlags = new Set(["force", "passphrase-stdin"]);
/** The options each command takes; anything else is a usage error. */
const optionsOf: Record<string, string[]> = {
  "token create": ["name", "project", "expires"], "user reset-two-factor": [], backup: [], doctor: [], "key export": ["out"], "key offsite enable": ["passphrase-stdin"], "key offsite disable": [],
  restore: ["from", "key-file", "passphrase-stdin", "force", "s3-endpoint", "s3-region", "s3-access-key-id"],
};

function parse(argv: string[]): Parsed {
  const out: Parsed = { words: [], flags: new Map(), json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--json") out.json = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = a.slice(2, eq === -1 ? undefined : eq);
      if (switchFlags.has(name) && eq === -1) { out.flags.set(name, ["true"]); continue; }
      if (!valueFlags.has(name)) throw new Usage(`Unknown option "--${name}".`);
      const value = eq === -1 ? argv[++i] : a.slice(eq + 1);
      if (value === undefined || value === "" || (eq === -1 && value.startsWith("--"))) throw new Usage(`--${name} needs a value.`);
      out.flags.set(name, [...(out.flags.get(name) ?? []), value]);
    } else if (a.startsWith("-")) throw new Usage(`Unknown option "${a}".`);
    else out.words.push(a);
  }
  return out;
}

class Fail extends Error {
  readonly code: number;
  readonly error: ApiError;
  constructor(code: number, error: ApiError) { super(error.message); this.code = code; this.error = error; }
}
const usageError = (message: string, hint = `Run \`${cmd} --help\`.`) =>
  new Fail(exitCodes.usage, apiError("validation_failed", { reason: "invalid_request" }, { message, hint }));

async function findOwner(db: Db) {
  const [org] = await db.select().from(organisation).orderBy(asc(organisation.createdAt), asc(organisation.id)).limit(1);
  if (!org) return null;
  const [o] = await db.select().from(user).where(and(eq(user.organisationId, org.id), eq(user.isOwner, true))).limit(1);
  return o ? { org, owner: o } : null;
}

async function setupLinkCommand(db: Db, baseUrl: string) {
  const done = { ok: true, status: "setup_complete", message: "Setup is already complete: this server has an owner. Sign in as the owner." };
  if (!(await getSetupStatus(db)).needed) return done;
  const org = await ensureOrganisation(db);
  try {
    const link = await createSetupLink(db, { organisationId: org.id, createdFrom: "server" });
    // The token is in the fragment, so browsers never send it to the server or a proxy and it stays out of access logs.
    const url = `${baseUrl}/setup#token=${link.token}`;
    // Not audited: audit_event needs a responsible user and no owner exists yet. The setup_link row itself records
    // created_from "server" and its time, and completing setup is audited as auth.setup.
    return { ok: true, status: "link_created", url, expiresAt: link.expiresAt.toISOString(), message: "Open this link in a browser to create the owner account. It works once." };
  } catch (e) {
    if (e instanceof ApiException && e.error.code === "conflict") return done; // an owner appeared meanwhile
    throw e;
  }
}

async function tokenCreateCommand(db: Db, p: Parsed) {
  const name = p.flags.get("name")?.[0]?.trim();
  if (!name) throw usageError("--name is required.", `Example: ${cmd} token create --name "my agent"`);
  if ((p.flags.get("name")?.length ?? 0) > 1 || (p.flags.get("expires")?.length ?? 0) > 1) throw usageError("--name and --expires can be given once.");
  let expiresAt: Date | null = null;
  const rawExpires = p.flags.get("expires")?.[0];
  if (rawExpires) {
    expiresAt = new Date(rawExpires);
    if (Number.isNaN(expiresAt.getTime())) throw usageError(`--expires "${rawExpires}" is not a date.`, "Use an ISO date such as 2027-01-31 or 2027-01-31T12:00:00Z.");
    if (expiresAt.getTime() <= Date.now()) throw new Fail(exitCodes.refused, apiError("validation_failed", { reason: "invalid_request" }, { message: "--expires is in the past.", hint: "Pick a future date." }));
  }
  const found = await findOwner(db);
  if (!found) {
    throw new Fail(exitCodes.setupNotComplete, apiError("conflict", { reason: "setup_not_complete" }, {
      message: "Setup is not complete: there is no owner yet, and a token must belong to a user.",
      hint: `Run \`${cmd} setup-link\`, have the person open the link and create the owner account, then run this again.`,
    }));
  }
  const { org, owner } = found;
  let projectIds: string[] | null = null;
  const refs = p.flags.get("project");
  if (refs) {
    const rows = await db.select({ id: project.id, slug: project.slug }).from(project)
      .where(and(eq(project.organisationId, org.id), or(...refs.flatMap((r) => [eq(project.id, r), eq(project.slug, r)]))));
    const missing = refs.filter((r) => !rows.some((x) => x.id === r || x.slug === r));
    if (missing.length) {
      throw new Fail(exitCodes.refused, apiError("not_found", { reason: "projects_missing", missing }, {
        message: `No project matches: ${missing.join(", ")}.`, hint: "Use a project ID or slug that exists on this server.",
      }));
    }
    projectIds = [...new Set(rows.map((r) => r.id))];
  }
  const created = await db.transaction(async (tx) => {
    const t = await createToken(tx, {
      organisationId: org.id, userId: owner.id, name, scopes: [...defaultTokenScopes], projectIds, expiresAt, createdFrom: "server",
    });
    await recordAudit(tx, {
      by: serverOrigin(org.id, owner.id), action: "token.create", target: { type: "token", id: t.id }, organisationId: org.id,
      detail: { name, scopes: t.scopes, projectIds, expiresAt: t.expiresAt },
    });
    return t;
  });
  return {
    ok: true,
    token: { id: created.id, name: created.name, scopes: created.scopes, projectIds: created.projectIds, expiresAt: created.expiresAt, createdFrom: created.createdFrom },
    secret: created.secret,
    message: "Store the secret now: it is shown once and cannot be recovered.",
  };
}

async function resetTwoFactorCommand(db: Db, emailArg: string) {
  const email = emailArg.trim().toLowerCase();
  const found = await findOwner(db);
  const [row] = found ? await db.select().from(user).where(and(eq(user.organisationId, found.org.id), eq(user.email, email))) : [];
  if (!found || !row) {
    throw new Fail(exitCodes.refused, apiError("not_found", undefined, { message: `No user has the email ${email}.`, hint: "Check the address. People sign in with the email they were invited with." }));
  }
  if (!row.twoFactorEnabled) {
    throw new Fail(exitCodes.refused, apiError("conflict", { reason: "two_factor_off" }, { message: `Two-factor sign-in is not on for ${email}.`, hint: "There is nothing to reset." }));
  }
  await db.transaction(async (tx) => {
    await clearTwoFactor(tx, row.id);
    await revokeAllSessionsForUser(tx, row.id);
    await recordAudit(tx, {
      by: serverOrigin(found.org.id, found.owner.id), action: "user.two_factor_reset", target: { type: "user", id: row.id }, organisationId: found.org.id,
      detail: { email, via: "admin_command" },
    });
  });
  return {
    ok: true, reset: { id: row.id, email },
    warning: "Two-factor sign-in is now OFF for this account and its browser sessions are signed out. Its tokens still work. Anyone who knows the password can sign in until two-factor is turned on again on the Account screen.",
  };
}

async function statusCommand(db: Db, baseUrl: string) {
  const s = await getSetupStatus(db);
  return { ok: true, setupComplete: !s.needed, hasLiveSetupLink: s.hasLiveLink, publicBaseUrl: baseUrl, database: "reachable" };
}

/** The doctor: a report even when the database is down (the checks that need it fail with that as the reason). */
async function doctorCommand(db: Db, settings: ReturnType<typeof readSettings>, json: boolean, io: AdminIo): Promise<number> {
  const found = await findOwner(db).catch(() => null);
  const up = await db.execute(sql`select 1`).then(() => true, () => false);
  const probes = realProbes({
    db, organisationId: found?.org.id ?? "", dataDir: settings.dataDir, publicBaseUrl: settings.publicBaseUrl, caddyAdminUrl: settings.caddyAdminUrl,
    caddyHttpsUrl: settings.caddyHttpsUrl, version: serverVersion(), hostLevel: settings.hostLevel,
  });
  const down = (): never => { throw new Error("the database is not reachable"); };
  const report = await runChecks(up ? probes : { ...probes, backup: down, offServer: down, pendingMigrations: down, services: down, storage: down });
  io.stdout(json ? JSON.stringify(report) + "\n" : doctorText(report) + "\n");
  return report.ok ? exitCodes.ok : exitCodes.doctorFailed;
}

/** A platform backup through the server's own job (so it is the one a restore understands, and is copied off the server too), waited for. */
async function backupCommand(db: Db, dataDir: string) {
  const [org] = await db.select().from(organisation).orderBy(asc(organisation.createdAt), asc(organisation.id)).limit(1);
  if (!org) throw new Fail(exitCodes.setupNotComplete, apiError("conflict", { reason: "setup_not_complete" }, { message: "Setup is not complete: there is nothing to back up yet.", hint: `Run \`${cmd} setup-link\` and set the server up first.` }));
  const [row] = await queueBackups(db, () => new Date(), org.id, await resolveTargets(db, org.id, "platform"), "manual");
  const end = Date.now() + 30 * 60_000;
  for (;;) {
    const [r] = await db.select().from(backupTable).where(eq(backupTable.id, row!.id));
    if (r && r.status !== "running") {
      if (r.status !== "succeeded" || !r.localPath) throw new Fail(exitCodes.refused, apiError("internal", undefined, { message: `The backup failed: ${r.error ?? "no reason was recorded"}.`, hint: "Check free disk space and the server's log (docker logs), then run this again." }));
      return { ok: true, backup: { id: r.id, status: r.status, file: `${dataDir}/${r.localPath}`, sizeBytes: r.sizeBytes, remote: r.remoteStatus } };
    }
    if (Date.now() > end) throw new Fail(exitCodes.refused, apiError("internal", undefined, { message: "The backup did not finish in 30 minutes.", hint: "It may still be running: look at the list of backups." }));
    await new Promise((done) => setTimeout(done, 1000));
  }
}

function human(r: Record<string, unknown>): string {
  const lines: string[] = [];
  if (r.status === "link_created") lines.push(String(r.message), `  ${r.url}`, `Expires: ${r.expiresAt}`);
  else if (r.status === "setup_complete") lines.push(String(r.message));
  else if (r.warning) lines.push(`Reset two-factor sign-in for ${(r.reset as { email: string }).email}.`, `WARNING: ${r.warning}`);
  else if (r.secret) {
    const t = r.token as { id: string; name: string; scopes: string[]; projectIds: string[] | null; expiresAt: string | null };
    lines.push(`Created token "${t.name}" (${t.id}). Scopes: ${t.scopes.join(", ")}.`,
      `Projects: ${t.projectIds ? t.projectIds.join(", ") : "all the owner can reach"}. Expires: ${t.expiresAt ?? "never"}.`,
      String(r.message), String(r.secret));
  } else {
    const setup = r.setupComplete ? "yes" : r.setupComplete === null ? "unknown" : `no (${r.hasLiveSetupLink ? "a setup link is live" : `run \`${cmd} setup-link\``})`;
    lines.push(`Setup complete: ${setup}`, `Public base URL: ${r.publicBaseUrl}`, `Database: ${r.database}`);
  }
  return lines.join("\n") + "\n";
}

/** Runs one admin command and returns its exit code. Writes only to the injected streams. */
export async function runAdmin(argv: string[], io: AdminIo): Promise<number> {
  const json = argv.includes("--json");
  const fail = (f: Fail) => {
    io.stderr(json ? JSON.stringify({ ok: false, error: f.error }) + "\n" : `Error: ${f.error.message}\n${f.error.hint}\n`);
    return f.code;
  };
  let db: Db | undefined;
  try {
    const p = parse(argv);
    if (p.help || p.words.length === 0) {
      io.stdout(json ? JSON.stringify({ ok: true, help: HELP }) + "\n" : HELP);
      return exitCodes.ok;
    }
    const [a] = p.words;
    const isUserReset = p.words[0] === "user" && p.words[1] === "reset-two-factor";
    const name = isUserReset ? "user reset-two-factor" : p.words.join(" ");
    if (isUserReset && p.words.length !== 3) throw usageError("user reset-two-factor takes one email address.", `Example: ${cmd} user reset-two-factor owner@example.com`);
    if (name !== "setup-link" && name !== "status" && !(name in optionsOf)) throw usageError(`Unknown command "${name}".`);
    const allowed = optionsOf[name] ?? [];
    for (const f of p.flags.keys()) if (!allowed.includes(f)) throw usageError(`${name} does not take --${f}.`);

    let settings;
    try { settings = readSettings(io.env); } catch (e) {
      if (e instanceof SettingsError) throw usageError(e.message, "Run this through camp-admin so it uses the server container's environment.");
      throw e;
    }
    const baseUrl = settings.publicBaseUrl.replace(/\/+$/, "");
    db = createDb(settings.databaseUrl);
    if (name === "key export") {
      let exported;
      try { exported = keyExport(settings, p.flags.get("out")?.[0]); } catch (e) {
        if (e instanceof ApiException) throw e;
        throw new Fail(exitCodes.refused, apiError("not_found", undefined, { message: `The key file ${settings.keyFile} could not be read.`, hint: "Run this through camp-admin, inside the server container." }));
      }
      io.stderr(`${KEY_EXPORT_WARNING}\n${exported.wrote ? `Written to ${exported.wrote} (mode 600) inside the container. Move it off this server, then delete it.\n` : ""}`);
      // Best effort: the key can be exported when the database is down, but then there is no audit row.
      const found = await findOwner(db).catch(() => null);
      if (found) await recordAudit(db, { by: serverOrigin(found.org.id, found.owner.id), action: "key.export", target: { type: "server", id: "this" }, organisationId: found.org.id, detail: { toFile: exported.wrote !== null } }).catch(() => undefined);
      io.stdout(json ? JSON.stringify({ ok: true, key: exported.text.trim(), writtenTo: exported.wrote }) + "\n" : exported.wrote ? `Written to ${exported.wrote}\n` : exported.text);
      return exitCodes.ok;
    }
    if (name === "doctor") return await doctorCommand(db, settings, json, io);
    try { await db.execute(sql`select 1`); } catch {
      if (a === "status") {
        const r = { ok: true, setupComplete: null, hasLiveSetupLink: null, publicBaseUrl: baseUrl, database: "unreachable" };
        io.stdout(json ? JSON.stringify(r) + "\n" : human(r));
        return exitCodes.databaseUnreachable;
      }
      throw new Fail(exitCodes.databaseUnreachable, apiError("internal", undefined, {
        message: "Cannot reach the database.", hint: "Check that the database container is running and CAMP_DATABASE_URL is right.",
      }));
    }
    if (name === "key offsite enable" || name === "key offsite disable") {
      const lines = name === "key offsite enable" ? (await readLines(io)) : [];
      const passphrase = name === "key offsite enable" ? (p.flags.has("passphrase-stdin") ? lines[0] ?? "" : null) : null;
      if (name === "key offsite enable" && passphrase === null) throw usageError("key offsite enable reads the passphrase from standard input: add --passphrase-stdin.");
      const message = await keyOffsite(db, settings, passphrase);
      io.stdout(json ? JSON.stringify({ ok: true, message }) + "\n" : `${message}\n`);
      return exitCodes.ok;
    }
    if (name === "backup") {
      const r = await backupCommand(db, settings.dataDir);
      io.stdout(json ? JSON.stringify(r) + "\n" : `Backup ${r.backup.id} ${r.backup.status}: ${r.backup.file}\n`);
      return exitCodes.ok;
    }
    if (name === "restore") {
      const from = p.flags.get("from")?.[0];
      if (!from) throw usageError("--from is required.", `Example: ${cmd} restore --from /var/lib/nomad/restore --key-file /var/lib/nomad/old.key`);
      const lines = await readLines(io);
      const wantsS3 = from.startsWith("s3://");
      const secret = wantsS3 ? lines.shift() ?? "" : "";
      if (wantsS3 && (!p.flags.has("s3-endpoint") || !p.flags.has("s3-access-key-id") || !secret)) throw usageError("An s3:// source needs --s3-endpoint, --s3-access-key-id and the secret key as the first line of standard input.");
      const result = await restoreCommand(db, settings, {
        from, force: p.flags.has("force"), ...(p.flags.has("key-file") ? { keyFile: p.flags.get("key-file")![0]! } : {}),
        ...(p.flags.has("passphrase-stdin") ? { passphrase: lines[0] ?? "" } : {}),
        ...(wantsS3 ? { s3: { endpoint: p.flags.get("s3-endpoint")![0]!, region: p.flags.get("s3-region")?.[0] ?? "us-east-1", accessKeyId: p.flags.get("s3-access-key-id")![0]!, secret } } : {}),
      }, (line) => io.stderr(`${line}\n`));
      io.stdout(json ? JSON.stringify({ ok: true, restore: result.report, restartRequired: true }) + "\n" : `${result.text}\nThe server must now be started again to take the restored key and database and build the apps. ${cmd} does that when this ends.\n`);
      return exitCodes.ok;
    }
    const result = isUserReset ? await resetTwoFactorCommand(db, p.words[2]!)
      : a === "setup-link" ? await setupLinkCommand(db, baseUrl)
      : a === "status" ? await statusCommand(db, baseUrl)
        : await tokenCreateCommand(db, p);
    io.stdout(json ? JSON.stringify(result) + "\n" : human(result));
    return exitCodes.ok;
  } catch (e) {
    if (e instanceof Fail) return fail(e);
    if (e instanceof Usage) return fail(usageError(e.message));
    const err = toApiError(e);
    // Domain refusals (for example the scope check) are exit 5; anything unrecognised is exit 1, with no detail leaked.
    return fail(new Fail(err.code === "internal" ? exitCodes.internal : exitCodes.refused, err));
  } finally {
    if (db) await closeDb(db).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await runAdmin(process.argv.slice(2), {
    stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s), env: process.env,
  });
  // `restore` talks to Docker, whose connections stay open: without this the finished command never ends, and `camp-admin` never restarts the server (found by e2e/phase-6.test.ts).
  process.exit();
}
