import { and, asc, eq, or, sql } from "drizzle-orm";
import { resolve } from "node:path";
import { brand } from "@nomad-deploy/schema/brand";
import { defaultTokenScopes } from "@nomad-deploy/schema/entities/token";
import { ApiException, apiError, toApiError } from "@nomad-deploy/schema/errors";
import type { ApiError } from "@nomad-deploy/schema/errors";
import { recordAudit, serverOrigin } from "../audit.ts";
import { createSetupLink, ensureOrganisation, getSetupStatus } from "../auth/setup.ts";
import { createToken } from "../auth/tokens.ts";
import { closeDb, createDb } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { organisation, project, user } from "../db/schema.ts";
import { readSettings, SettingsError } from "../http/env.ts";

// The server-only admin command. It runs inside the server container (see install/nd-admin), against the
// same database the server uses. Whoever can run it already controls the machine, so it has no sign-in.
// It can print a setup link and create a token with the DEFAULT scopes only; there is no flag for scopes.

export const exitCodes = { ok: 0, internal: 1, usage: 2, setupNotComplete: 3, databaseUnreachable: 4, refused: 5 } as const;

export interface AdminIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: Record<string, string | undefined>;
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
  status                          Whether setup is complete, the public base URL, database reachability.

Options:
  --json        Print exactly one JSON object on stdout; errors go to stderr as JSON.
  -h, --help    Show this help.

Exit codes:
  0  success (including "setup is already complete" for setup-link)
  1  unexpected error
  2  bad usage, or the server's environment is incomplete
  3  setup is not complete: open the setup link first (token create)
  4  cannot reach the database
  5  refused (for example an unknown project, or a date in the past)
`;

class Usage extends Error {}

interface Parsed { words: string[]; flags: Map<string, string[]>; json: boolean; help: boolean }

const valueFlags = new Set(["name", "project", "expires"]);

function parse(argv: string[]): Parsed {
  const out: Parsed = { words: [], flags: new Map(), json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--json") out.json = true;
    else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = a.slice(2, eq === -1 ? undefined : eq);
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

async function statusCommand(db: Db, baseUrl: string) {
  const s = await getSetupStatus(db);
  return { ok: true, setupComplete: !s.needed, hasLiveSetupLink: s.hasLiveLink, publicBaseUrl: baseUrl, database: "reachable" };
}

function human(r: Record<string, unknown>): string {
  const lines: string[] = [];
  if (r.status === "link_created") lines.push(String(r.message), `  ${r.url}`, `Expires: ${r.expiresAt}`);
  else if (r.status === "setup_complete") lines.push(String(r.message));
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
    const [a, b] = p.words;
    const known = ((a === "setup-link" || a === "status") && p.words.length === 1) || (a === "token" && b === "create" && p.words.length === 2);
    if (!known) throw usageError(`Unknown command "${p.words.join(" ")}".`);
    if (a !== "token" && p.flags.size > 0) throw usageError(`${a} takes no options other than --json.`);

    let settings;
    try { settings = readSettings(io.env); } catch (e) {
      if (e instanceof SettingsError) throw usageError(e.message, "Run this through nd-admin so it uses the server container's environment.");
      throw e;
    }
    const baseUrl = settings.publicBaseUrl.replace(/\/+$/, "");
    db = createDb(settings.databaseUrl);
    try { await db.execute(sql`select 1`); } catch {
      if (a === "status") {
        const r = { ok: true, setupComplete: null, hasLiveSetupLink: null, publicBaseUrl: baseUrl, database: "unreachable" };
        io.stdout(json ? JSON.stringify(r) + "\n" : human(r));
        return exitCodes.databaseUnreachable;
      }
      throw new Fail(exitCodes.databaseUnreachable, apiError("internal", undefined, {
        message: "Cannot reach the database.", hint: "Check that the database container is running and ND_DATABASE_URL is right.",
      }));
    }
    const result = a === "setup-link" ? await setupLinkCommand(db, baseUrl)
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
}
