import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedProject, withTestDb } from "../../test/db.ts";
import { completeSetup } from "../auth/setup.ts";
import { createSession, getSession } from "../auth/sessions.ts";
import { verifyToken } from "../auth/tokens.ts";
import { readKeyInput } from "../backups/keyfile.ts";
import { auditEvent, backupSetting, organisation, recoveryCode, setupLink, token, user } from "../db/schema.ts";
import { exitCodes, runAdmin } from "./cli.ts";

const t = withTestDb();
beforeEach(() => t.reset());

const BASE = "https://deploy.example.test";

async function run(argv: string[], env: Record<string, string | undefined> = {}, stdin = "") {
  let out = "";
  let err = "";
  const code = await runAdmin(argv, {
    stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, stdin: async () => stdin,
    env: { CAMP_DATABASE_URL: t.url, CAMP_DATA_DIR: "/tmp/nd", CAMP_PUBLIC_BASE_URL: `${BASE}/`, ...env },
  });
  return { code, out, err };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const one = (s: string) => { expect(s.endsWith("\n")).toBe(true); return JSON.parse(s) as Record<string, any>; };

async function ownerExists() {
  const link = one((await run(["setup-link", "--json"])).out);
  const rawToken = new URL(link.url).hash.slice("#token=".length);
  await completeSetup(t.db, { rawToken, email: "owner@example.test", password: "correct horse battery staple", serverAddress: "203.0.113.5" });
}

describe("setup-link", () => {
  it("prints a fragment URL on the public base URL whose token completes setup", async () => {
    const r = await run(["setup-link", "--json"]);
    expect(r.code).toBe(exitCodes.ok);
    expect(r.err).toBe("");
    const j = one(r.out);
    expect(j.status).toBe("link_created");
    expect(j.url).toMatch(new RegExp(`^${BASE}/setup#token=[A-Za-z0-9_-]{43}$`));
    const rawToken = new URL(j.url).hash.slice("#token=".length);
    const done = await completeSetup(t.db, { rawToken, email: "o@example.test", password: "correct horse battery staple", serverAddress: "203.0.113.5" });
    expect(done).toBeTruthy();
    const [row] = await t.db.select().from(setupLink);
    expect(row!.createdFrom).toBe("server");
  });

  it("prints the URL in human mode and records no audit row before an owner exists", async () => {
    const r = await run(["setup-link"]);
    expect(r.out).toContain(`${BASE}/setup#token=`);
    expect(await t.db.select().from(auditEvent)).toHaveLength(0);
  });

  it("says setup is complete after an owner exists, exit 0", async () => {
    await ownerExists();
    const r = await run(["setup-link", "--json"]);
    expect(r.code).toBe(0);
    expect(one(r.out)).toMatchObject({ ok: true, status: "setup_complete" });
    expect(one(r.out).url).toBeUndefined();
  });
});

describe("token create", () => {
  it("fails with exit 3 before setup, JSON error on stderr", async () => {
    const r = await run(["token", "create", "--name", "agent", "--json"]);
    expect(r.code).toBe(exitCodes.setupNotComplete);
    expect(r.out).toBe("");
    const e = one(r.err);
    expect(e.ok).toBe(false);
    expect(e.error.hint).toContain("setup-link");
    expect(await t.db.select().from(token)).toHaveLength(0);
  });

  it("creates a default-scope server token whose secret verifies, and audits it with origin server", async () => {
    await ownerExists();
    const r = await run(["token", "create", "--name", "agent", "--json"]);
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    const j = one(r.out);
    expect(j.token).toMatchObject({ name: "agent", scopes: ["deploy", "logs:read", "rollback"], createdFrom: "server", projectIds: null });
    const principal = await verifyToken(t.db, j.secret);
    expect(principal).toMatchObject({ scopes: ["deploy", "logs:read", "rollback"], projectIds: null, isOwner: true });
    const [ev] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "token.create"));
    expect(ev).toMatchObject({ origin: "server", targetId: j.token.id });
    expect(JSON.stringify(ev!.detail)).not.toContain(j.secret);
  });

  it("prints the secret on stdout once in human mode", async () => {
    await ownerExists();
    const r = await run(["token", "create", "--name", "agent"]);
    expect(r.out.match(/camp_/g)).toHaveLength(1);
    expect(r.err).toBe("");
  });

  it("--project limits the token, by id or slug", async () => {
    await ownerExists();
    const org = (await t.db.select().from(organisation))[0]!;
    const p = await seedProject(t.db, org.id);
    const r = await run(["token", "create", "--name", "a", "--project", p.id, "--project", p.slug, "--json"]);
    expect(r.code).toBe(0);
    expect(one(r.out).token.projectIds).toEqual([p.id]);
    const bad = await run(["token", "create", "--name", "a", "--project", "nope", "--json"]);
    expect(bad.code).toBe(exitCodes.refused);
    expect(one(bad.err).error.code).toBe("not_found");
  });

  it("has no way to ask for scopes", async () => {
    await ownerExists();
    for (const flag of [["--scopes", "delete"], ["--scope", "secrets:read"], ["--scopes=delete"]]) {
      const r = await run(["token", "create", "--name", "a", ...flag, "--json"]);
      expect(r.code).toBe(exitCodes.usage);
      expect(one(r.err).ok).toBe(false);
    }
    expect(await t.db.select().from(token)).toHaveLength(0);
  });

  it("validates --name and --expires", async () => {
    await ownerExists();
    expect((await run(["token", "create"])).code).toBe(exitCodes.usage);
    expect((await run(["token", "create", "--name", "a", "--expires", "soon"])).code).toBe(exitCodes.usage);
    expect((await run(["token", "create", "--name", "a", "--expires", "2001-01-01"])).code).toBe(exitCodes.refused);
    const ok = await run(["token", "create", "--name", "a", "--expires", "2999-01-01", "--json"]);
    expect(one(ok.out).token.expiresAt).toBe("2999-01-01T00:00:00.000Z");
  });
});

describe("status, help and errors", () => {
  it("reports status before and after setup", async () => {
    const before = one((await run(["status", "--json"])).out);
    expect(before).toMatchObject({ ok: true, setupComplete: false, publicBaseUrl: BASE, database: "reachable" });
    await ownerExists();
    expect(one((await run(["status", "--json"])).out).setupComplete).toBe(true);
    expect((await run(["status"])).out).toContain("Setup complete: yes");
  });

  it("help lists the exit codes; unknown commands are usage errors in one JSON object", async () => {
    expect((await run(["--help"])).out).toContain("Exit codes:");
    const r = await run(["frobnicate", "--json"]);
    expect(r.code).toBe(exitCodes.usage);
    expect(one(r.err).error.code).toBe("validation_failed");
    expect(r.out).toBe("");
  });

  it("missing environment is a usage error", async () => {
    const r = await run(["status", "--json"], { CAMP_PUBLIC_BASE_URL: undefined });
    expect(r.code).toBe(exitCodes.usage);
    expect(one(r.err).error.message).toContain("CAMP_PUBLIC_BASE_URL");
  });

  it("an unreachable database exits 4", async () => {
    const env = { CAMP_DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" };
    const r = await run(["setup-link", "--json"], env);
    expect(r.code).toBe(exitCodes.databaseUnreachable);
    expect(one(r.err).error.message).toContain("database");
    const s = await run(["status", "--json"], env);
    expect(s.code).toBe(exitCodes.databaseUnreachable);
    expect(one(s.out).database).toBe("unreachable");
  });
});

describe("key export, the locked copy and restore (task 6.6)", () => {
  const key = randomBytes(32); // a throwaway key: never the real one
  let dir = "";
  let env: Record<string, string>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-cli-key-"));
    await writeFile(join(dir, "secret.key"), key);
    env = { CAMP_KEY_FILE: join(dir, "secret.key"), CAMP_DATA_DIR: dir };
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("prints the key as text on stdout, with the warning on stderr only, and audits it", async () => {
    await ownerExists();
    const r = await run(["key", "export"], env);
    expect(r.code).toBe(exitCodes.ok);
    expect(Buffer.from(r.out.trim(), "base64").equals(key)).toBe(true);
    expect(r.err).toContain("WARNING");
    expect(r.err).not.toContain(key.toString("base64"));
    expect(readKeyInput(Buffer.from(r.out)).equals(key)).toBe(true);
    const [row] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "key.export"));
    expect(row?.detail).toMatchObject({ toFile: false });
    expect(JSON.stringify(row)).not.toContain(key.toString("base64"));
  });

  it("writes the key to a new file (mode 600) and never over an existing one", async () => {
    const out = join(dir, "exported.key");
    const r = await run(["key", "export", "--out", out], env);
    expect(r.code).toBe(exitCodes.ok);
    expect(r.out).not.toContain(key.toString("base64"));
    expect(readKeyInput(await readFile(out)).equals(key)).toBe(true);
    if (process.platform !== "win32") expect((await stat(out)).mode & 0o777).toBe(0o600);
    const again = await run(["key", "export", "--out", out], env);
    expect(again.code).toBe(exitCodes.refused);
    expect(again.err).toContain("exists");
  });

  it("keeps a copy locked with a passphrase off the server only when asked, and never stores the passphrase", async () => {
    await ownerExists();
    const pass = "a long passphrase for the test";
    expect((await run(["key", "offsite", "enable"], env)).code).toBe(exitCodes.usage);
    expect((await run(["key", "offsite", "enable", "--passphrase-stdin"], env, "short\n")).code).toBe(exitCodes.refused);
    const on = await run(["key", "offsite", "enable", "--passphrase-stdin", "--json"], env, `${pass}\n`);
    expect(on.code, on.err).toBe(exitCodes.ok);
    expect(one(on.out).message).toContain("WARNING");
    const [s] = await t.db.select().from(backupSetting);
    expect(readKeyInput(Buffer.from(s!.keyEnvelope!), pass).equals(key)).toBe(true);
    expect(s!.keyEnvelope).not.toContain(pass);
    expect((await run(["key", "offsite", "disable"], env)).code).toBe(exitCodes.ok);
    expect((await t.db.select().from(backupSetting))[0]!.keyEnvelope).toBeNull();
  });

  it("restore needs --from and a key, and refuses a server that is not new before it changes anything", async () => {
    expect((await run(["restore"], env)).code).toBe(exitCodes.usage);
    expect((await run(["restore", "--from", dir], env)).code).toBe(exitCodes.refused); // no key file given
    await ownerExists();
    const r = await run(["restore", "--from", dir, "--key-file", join(dir, "secret.key")], env);
    expect(r.code).toBe(exitCodes.refused);
    expect(r.err).toContain("not new");
    expect(r.err).toContain("Nothing was changed");
    expect(existsSync(join(dir, "restoring"))).toBe(false); // the server was never told to stop serving
    const unknown = await run(["restore", "--frm", dir], env);
    expect(unknown.code).toBe(exitCodes.usage);
    const wrongOption = await run(["token", "create", "--name", "x", "--force"], env);
    expect(wrongOption.code).toBe(exitCodes.usage);
  });

  it("an s3 source needs its endpoint, key id and the secret on standard input", async () => {
    const r = await run(["restore", "--from", "s3://bucket/prefix", "--key-file", join(dir, "secret.key")], env);
    expect(r.code).toBe(exitCodes.usage);
    expect(r.err).toContain("standard input");
  });
});

describe("user reset-two-factor", () => {
  async function ownerWithTwoFactor() {
    await ownerExists();
    const [u] = await t.db.select().from(user);
    await t.db.update(user).set({ twoFactorEnabled: true, twoFactorSecret: "x", twoFactorLastStep: 5 }).where(eq(user.id, u!.id));
    await t.db.insert(recoveryCode).values({ userId: u!.id, codeHash: "h" });
    return u!;
  }

  it("turns two-factor off for the owner, ends sessions, keeps tokens, audits with origin server and warns", async () => {
    const u = await ownerWithTwoFactor();
    const s = await createSession(t.db, { userId: u.id, organisationId: u.organisationId });
    await run(["token", "create", "--name", "agent"]);
    const r = await run(["user", "reset-two-factor", "Owner@Example.test", "--json"]);
    expect(r.code).toBe(0);
    expect(one(r.out)).toMatchObject({ ok: true, reset: { id: u.id, email: "owner@example.test" }, warning: expect.stringContaining("OFF") });
    const [after] = await t.db.select().from(user);
    expect(after).toMatchObject({ twoFactorEnabled: false, twoFactorSecret: null, twoFactorLastStep: null });
    expect(await t.db.select().from(recoveryCode)).toHaveLength(0);
    expect(await getSession(t.db, s.token)).toBeNull();
    expect(await t.db.select().from(token)).toHaveLength(1);
    const [ev] = await t.db.select().from(auditEvent).where(eq(auditEvent.action, "user.two_factor_reset"));
    expect(ev).toMatchObject({ origin: "server", targetId: u.id });
    expect((await run(["user", "reset-two-factor", "owner@example.test"])).code).toBe(exitCodes.refused); // already off now
  });

  it("prints the warning in plain output", async () => {
    await ownerWithTwoFactor();
    const r = await run(["user", "reset-two-factor", "owner@example.test"]);
    expect(r.out).toContain("WARNING:");
  });

  it("refuses an unknown email, a missing email and extra options", async () => {
    await ownerWithTwoFactor();
    expect((await run(["user", "reset-two-factor", "nobody@example.test"])).code).toBe(exitCodes.refused);
    expect((await run(["user", "reset-two-factor"])).code).toBe(exitCodes.usage);
    expect((await run(["user", "reset-two-factor", "owner@example.test", "--name", "x"])).code).toBe(exitCodes.usage);
    expect((await t.db.select().from(user))[0]!.twoFactorEnabled).toBe(true);
  });
});

describe("doctor", () => {
  const dir = () => mkdtemp(join(tmpdir(), "nd-doctor-"));

  it("prints the report as one JSON document with every check, and its exit code is 6 exactly when one failed", async () => {
    const d = await dir();
    try {
      const r = await run(["doctor", "--json"], { CAMP_DATA_DIR: d });
      const j = one(r.out);
      expect(j.checks.map((c: { name: string }) => c.name)).toContain("migrations");
      expect(j.checks.find((c: { name: string }) => c.name === "migrations").status).toBe("ok");
      expect(r.code).toBe(j.ok ? exitCodes.ok : exitCodes.doctorFailed);
    } finally { await rm(d, { recursive: true, force: true }); }
  });

  it("fails the disk check, and so exits 6, when the data folder is not there; the text says what to do", async () => {
    const r = await run(["doctor"], { CAMP_DATA_DIR: "/nonexistent/nd-data" });
    expect(r.code).toBe(exitCodes.doctorFailed);
    expect(r.out).toMatch(/FAIL\s+disk: Could not check this/);
    expect(r.out).toMatch(/fix: /);
  });

  it("still reports when the database is down: the checks that need it fail and say why", async () => {
    const d = await dir();
    try {
      const r = await run(["doctor", "--json"], { CAMP_DATA_DIR: d, CAMP_DATABASE_URL: "postgres://nomad:x@127.0.0.1:1/nomad" });
      const j = one(r.out);
      expect(r.code).toBe(exitCodes.doctorFailed);
      for (const name of ["migrations", "backup", "services"]) {
        const c = j.checks.find((x: { name: string }) => x.name === name);
        expect(c.status, name).toBe("fail");
        expect(c.message).toContain("database is not reachable");
      }
      expect(j.checks.find((x: { name: string }) => x.name === "version").status).toBe("ok");
    } finally { await rm(d, { recursive: true, force: true }); }
  });

  it("takes no options", async () => {
    expect((await run(["doctor", "--name", "x"])).code).toBe(exitCodes.usage);
  });
});
