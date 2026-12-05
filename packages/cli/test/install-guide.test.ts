import { spawn } from "node:child_process";
import { cpSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { backupDefaults, backupKinds } from "@onenomad/schema/entities/backup";
import { apiError } from "@onenomad/schema/errors";
import { ENVELOPE_NAME } from "../../../apps/server/src/backups/keyfile.ts";
import { SOURCES_CAP_BYTES } from "../../../apps/server/src/backups/mirror.ts";
import { runAdmin, exitCodes as adminCodes } from "../../../apps/server/src/admin/cli.ts";
import { exitCodes } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// Keeps docs/agents/INSTALL.md true. Conventions of the guide: a `sh` fence holds commands, `text` and `json` fences hold
// output, `sh-future` holds commands that do not work yet, and publish-time placeholders are <UPPER-CASE>.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const guide = readFileSync(join(root, "docs/agents/INSTALL.md"), "utf8");
const installSh = readFileSync(join(root, "install/install.sh"), "utf8");
const sampleDir = join(root, "e2e/fixtures/sample-app");

afterAll(cleanTempDirs);

const fences = [...guide.matchAll(/^```(\S*)\n([\s\S]*?)^```/gm)].map((m) => ({ kind: m[1]!, body: m[2]! }));
const shLines = fences.filter((f) => f.kind === "sh").flatMap((f) => f.body.split("\n")).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

/** The text under a heading, up to the next heading. */
function section(heading: string): string {
  const i = guide.indexOf(heading);
  expect(i, `heading ${heading}`).toBeGreaterThanOrEqual(0);
  const rest = guide.slice(i + heading.length);
  return rest.slice(0, rest.search(/^#{1,4} /m) === -1 ? undefined : rest.search(/^#{1,4} /m));
}
const firstCells = (text: string): string[] => [...text.matchAll(/^\| ([^|]+?) \|/gm)].map((m) => m[1]!.trim());
const codesIn = (text: string): number[] => firstCells(text).filter((c) => /^\d+$/.test(c)).map(Number);

function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

describe("the install guide: the camp commands", () => {
  const commands = shLines
    .flatMap((l) => l.split(/&&|\|\||;|\|/))
    .map((s) => s.trim())
    .filter((s) => s.startsWith("camp ") && !s.startsWith("camp()"));

  it("has commands to check", () => {
    expect(commands.length).toBeGreaterThan(12);
  });

  it("parses every one with the real CLI", async () => {
    const fake = await startFakeServer((_req, res) => sendJson(res, 404, apiError("not_found")));
    const sample = makeTempDir("nd-sample-");
    cpSync(sampleDir, sample, { recursive: true });
    try {
      for (const command of commands) {
        const argv = words(
          command
            .replace(/\s\d?>\s*\S+/g, "")
            .replace(/\s<\s*\S+/g, "")
            .replace(/"?\$CAMP_SERVER"?/g, fake.url)
            .replace(/"?\$\{?[A-Z_]+\}?"?/g, "x")
            .replace(/<[^>]*>/g, "x"),
        ).slice(1);
        if (argv[0] === "deploy") argv.splice(1, 0, sample); // never pack the working folder
        const r = await runCli(argv, { env: { CAMP_SERVER: fake.url, CAMP_TOKEN: `${brand.tokenPrefix}x`.padEnd(24, "x") }, stdinText: "token" });
        const usage = r.code === 2 && /unknown (option|command)|missing required argument|too many arguments|argument missing|required option|invalid argument|excess arguments/i.test(r.stderr);
        expect(usage, `${command}\n${r.stderr}`).toBe(false);
      }
    } finally {
      await fake.close();
    }
  });
});

describe("the install guide: the installer", () => {
  const help = /usage\(\) \{\n {2}cat <<'EOF'\n([\s\S]*?)\nEOF/.exec(installSh)![1]!;
  const helpCodes = [...(help.split("Exit codes:")[1] ?? "").matchAll(/^\s+(\d+)\s\s/gm)].map((m) => Number(m[1]));
  const helpFlags = [...help.matchAll(/^\s+(?:-h, )?(--[a-z-]+)/gm)].map((m) => m[1]!);

  it("lists exactly the exit codes of install.sh --help", () => {
    expect(helpCodes.length).toBeGreaterThan(10);
    expect(codesIn(section("### Installer exit codes")).sort((a, b) => a - b)).toEqual([...helpCodes].sort((a, b) => a - b));
  });

  it("lists exactly the flags of install.sh --help, and every flag it uses exists", () => {
    const table = firstCells(section("#### Installer flags")).map((c) => c.replaceAll("`", "")).filter((c) => c.startsWith("--"));
    expect(table.sort()).toEqual([...helpFlags].sort());
    for (const line of shLines.filter((l) => l.includes("install.sh"))) {
      for (const flag of line.match(/--[a-z-]+/g) ?? []) expect(helpFlags, line).toContain(flag);
    }
  });
});

describe("the install guide: domain mode (task 1.49)", () => {
  const rows = (heading: string) => section(heading).split("\n").filter((l) => l.startsWith("|"));
  const row = (code: number) => rows("### Installer exit codes").find((l) => l.startsWith(`| ${code} |`)) ?? "";

  it("gives the two new exit codes the names the installer reports them under, and says what to do", () => {
    for (const [code, name] of [[31, "dns"], [32, "certificate"]] as const) {
      expect(row(code), `exit ${code}`).toContain(`\`${name}\``);
      expect(installSh).toMatch(new RegExp(`(?:check_fail|fail_now) ${name} \\$EX_${name === "dns" ? "DNS" : "CERT"}\\b`));
    }
    expect(row(31)).toContain("DNS only");
    expect(row(31)).toContain("nd-dns-check");
    expect(guide).toContain("sudo docker logs nomad-caddy");
  });

  it("names the two DNS records, that they must not be proxied, and the wildcard", () => {
    const s = guide.slice(guide.indexOf("### 3.2 Domain mode"), guide.indexOf("### 3.3 Moving"));
    expect(s).toContain("*.basecamp.example.com");
    expect(s).toMatch(/DNS only/);
    expect(s).toMatch(/orange cloud/);
    expect(s).toContain("nd-dns-check");
  });

  it("states the certificate limits with their source, and that each app address is its own certificate", () => {
    const s = guide.slice(guide.indexOf("### 3.2 Domain mode"), guide.indexOf("### 3.3 Moving"));
    expect(s).toContain("https://letsencrypt.org/docs/rate-limits/");
    expect(s).toMatch(/50 certificates per registered domain per 7 days/);
    expect(s).toMatch(/own certificate/);
  });

  it("lists the certificate failure kind, and every kind the guide names exists", async () => {
    const { diagnosisKinds } = await import("@onenomad/schema/entities/deployment");
    expect(diagnosisKinds).toContain("certificate_not_issued");
    expect(guide).toContain("`failure.kind` is `certificate_not_issued`");
    for (const m of guide.matchAll(/`failure\.kind` is `([a-z_]+)`/g)) expect(diagnosisKinds as readonly string[], m[1]).toContain(m[1]);
  });

  it("moves a server from an IP address to a domain with flags the installer has, and keeps IP mode's warning to IP mode", () => {
    expect(section("### 3.3 Moving a server")).toContain("--server-ip");
    expect(section("### Security notes")).toMatch(/plain-HTTP warning applies to IP mode only/);
  });
});

describe("the install guide: IP mode with HTTPS (task 2.13)", () => {
  const ip = () => section("### 3.1 IP mode");

  it("names the three forms of the address, https://<IPv4> as the default, and the installer takes each", () => {
    expect(section("## 3. The public address")).toContain("`https://<IPv4>`, for example `https://203.0.113.9` (also what you get with no flag)");
    expect(guide).toContain('export PUBLIC_URL="https://$SERVER_IP"');
    for (const form of ["https://<IPv4 address>", "http://<IPv4 address> for plain HTTP", "https://<domain>"]) expect(installSh, form).toContain(form);
  });

  it("says the certificate is the short-lived one, that a missing one is a fallback and not a failure, and what to tell the person", () => {
    expect(ip()).toContain("`shortlived`");
    expect(ip()).toMatch(/not a failure/);
    expect(ip()).toContain('"tls":"http-fallback"');
    expect(section("### Security notes")).toMatch(/`"tls":"acme-ip"`\) the dashboard is HTTPS/);
    expect(guide).toMatch(/\[Only if the result says `"tls":"http-fallback"` or `"tls":"none"`, add:/);
  });

  it("documents every value of the result's tls field that the installer can print, and no other", () => {
    const printed = new Set([...installSh.matchAll(/tls_kind=([a-z-]+)/g)].map((m) => m[1]!));
    expect(printed).toEqual(new Set(["none", "acme-domain", "acme-ip", "http-fallback"]));
    const install = guide.slice(guide.indexOf("## 2. Install"), guide.indexOf("## 3. The public address"));
    for (const value of printed) expect(install, value).toContain(`\`${value}\``);
  });

  it("says the address is http until its own certificate is in, and that an upgrade moves an older install", () => {
    expect(guide).toMatch(/`https:\/\/` once Caddy holds the certificate for that name and `http:\/\/` until then/);
    expect(ip()).toContain("**A server installed by IP address before this**");
  });
});

describe("the install guide: variables, previews, domains and GitHub (task 2.12)", () => {
  /** A section of the guide up to the next `##` or `###` heading (`section` stops at the `# on the ...` comments inside code blocks). */
  const part = (h: string) => guide.slice(guide.indexOf(h) + h.length).split(/\n#{2,3} /)[0]!;
  const used = (prefix: string) => shLines.filter((l) => new RegExp(`\\bcamp ${prefix}\\b`).test(l));

  it("shows every command of the four sections, each with the flag the text names", () => {
    for (const p of ["env list", "env set", "env import", "env rm", "deploy --preview", "previews list", "previews rm", "domains add", "domains verify", "domains list", "domains rm", "github status", "github repos", "apps import", "apps sync"]) {
      expect(used(p).length, p).toBeGreaterThan(0);
    }
    expect(used("env set").some((l) => l.includes("--secret") && l.startsWith("printf %s"))).toBe(true); // a value reaches it on standard input only
    expect(used("env set").some((l) => l.includes("--from-file"))).toBe(true);
    expect(shLines.some((l) => l.includes("--preview") && l.includes("env set"))).toBe(true);
    expect(shLines.some((l) => l.includes("--fork-previews"))).toBe(true);
    for (const l of used("env set")) expect(l, "a value on the command line").not.toMatch(/env set \S+=/);
  });

  it("says the claims about limits and names that the code holds", async () => {
    const { MAX_PREVIEWS_PER_APP } = await import("@onenomad/schema/entities/environment");
    const { envVarLimits, reservedEnvVarKeys } = await import("@onenomad/schema/entities/env-var");
    expect(guide).toContain(`At most ${MAX_PREVIEWS_PER_APP} previews per app`);
    expect(guide).toContain(`at most ${envVarLimits.perAppAndKind}`);
    expect(guide).toContain(`at most ${envVarLimits.valueMaxBytes / 1024} KiB`);
    expect(reservedEnvVarKeys).toEqual(["PORT"]);
    expect(guide).toContain("`PORT` is set by the platform");
    for (const kind of ["production", "preview"]) expect(guide).toContain(`\`${brand.productName}/${kind}\``);
    expect(guide).toContain("/github/connect");
  });

  it("lists error codes and reasons that exist, with the exit code the CLI gives each", async () => {
    const { errorCodes, errorStatus } = await import("@onenomad/schema/errors");
    const details = await import("@onenomad/schema/error-details");
    const { exitCodeForApiError } = await import("../src/errors.ts");
    const reasons = new Set<string>([...details.conflictReasons, ...details.notFoundReasons, ...details.validationReasons, ...details.forbiddenReasons, ...details.rollbackReasons]);
    const rows = section("### Error reasons from variables").split("\n").filter((l) => /^\| `/.test(l));
    expect(rows.length).toBeGreaterThan(10);
    const named = new Set<string>();
    for (const r of rows) {
      const [first, exit] = r.split("|").slice(1, 3).map((c) => c.trim());
      const [code, ...rest] = (first!.split(/ on | for /)[0]!.match(/`[a-z_]+`/g) ?? []).map((t) => t.slice(1, -1));
      expect(errorCodes as readonly string[], r).toContain(code);
      expect(exitCodeForApiError(code!, errorStatus(code as (typeof errorCodes)[number])), r).toBe(Number(exit));
      for (const reason of rest) { expect(reasons, r).toContain(reason); named.add(reason); }
      if (!rest.length) named.add(code!);
    }
    for (const n of ["github_needs_https", "github_error", "github_access_removed", "too_many_previews", "domain_taken"]) expect(named, n).toContain(n);
  });

  it("names the two failure kinds a deploy from GitHub can end with, each in a row of the failure table", async () => {
    const { diagnosisKinds } = await import("@onenomad/schema/entities/deployment");
    for (const k of ["source_unavailable", "source_too_large"]) {
      expect(diagnosisKinds as readonly string[]).toContain(k);
      expect(guide).toContain(`\`failure.kind\` is \`${k}\``);
    }
  });

  it("keeps the secret rules: no value on a command line, fork previews off by default, and what needs a person", () => {
    expect(part("### 7.1 ")).toMatch(/never goes on the command line/);
    expect(part("### 7.1 ")).toMatch(/does not have that scope/);
    expect(part("### 7.4 ")).toMatch(/Fork previews are off by default/);
    expect(part("### 7.4 ")).toMatch(/needs a person once/);
    expect(part("### 7.4 ")).toMatch(/HTTPS/);
    expect(part("### 7.3 ")).toMatch(/exits \*\*0 either way\*\*/);
    expect(part("### 7.3 ")).toContain("`check.passed`");
  });
});

describe("the install guide: camp-admin and the CLI's exit codes", () => {
  it("uses only subcommands and flags the admin command has", async () => {
    let help = "";
    await runAdmin(["--help"], { stdout: (s) => (help += s), stderr: () => {}, env: {} });
    expect(help).toContain("token create");
    let used = 0;
    for (const line of shLines.filter((l) => l.includes("camp-admin"))) {
      for (const m of line.matchAll(/camp-admin\s+((?:--[a-z]+|[a-z-]+|"[^"]*")(?:\s+(?:--[a-z]+|[a-z-]+|"[^"]*"))*)/g)) {
        const [sub, ...rest] = m[1]!.split(/\s+/);
        expect(["setup-link", "status", "token", "key", "restore", "backup", "doctor", "upgrade", "user"], line).toContain(sub);
        if (sub === "upgrade") { // runs the installer, so its flags are the installer's
          for (const flag of m[1]!.match(/--[a-z-]+/g) ?? []) expect(installSh, line).toContain(`${flag}`);
          used++;
          continue;
        }
        if (sub === "token") expect(rest[0], line).toBe("create");
        if (sub === "key") expect(["export", "offsite"], line).toContain(rest[0]);
        if (sub === "key" && rest[0] === "offsite") expect(["enable", "disable"], line).toContain(rest[1]);
        for (const flag of m[1]!.match(/--[a-z]+/g) ?? []) expect(help, line).toContain(flag);
        used++;
      }
    }
    expect(used).toBeGreaterThan(4);
  });

  it("lists exactly the camp-admin exit codes, plus the wrapper's 126 and 127", () => {
    expect(codesIn(section("#### camp-admin exit codes")).sort((a, b) => a - b)).toEqual([...Object.values(adminCodes), 126, 127].sort((a, b) => a - b));
  });

  it("lists exactly the CLI's exit codes, plus 130", () => {
    expect(codesIn(section("### CLI exit codes")).sort((a, b) => a - b)).toEqual([...Object.values(exitCodes), 130].sort((a, b) => a - b).filter((c) => c !== 0 || true));
  });
});

describe("the install guide: upgrade and the doctor (task 7.5)", () => {
  // Not section(): the shell blocks of these sections hold lines that start with "# on the server", which section() takes for headings.
  const body = (heading: string): string => {
    const i = guide.indexOf(heading);
    expect(i, heading).toBeGreaterThanOrEqual(0);
    const rest = guide.slice(i + heading.length);
    const j = rest.search(/^#{2,3} [0-9A-Z]/m);
    return j === -1 ? rest : rest.slice(0, j);
  };
  const rows = (heading: string) => body(heading).split("\n").filter((l) => l.startsWith("|"));
  const row = (heading: string, first: string) => rows(heading).find((l) => l.startsWith(`| ${first} |`) || l.startsWith(`| \`${first}\` |`)) ?? "";

  it("gives the three upgrade exit codes the names the installer reports them under, and says to stop at 35", () => {
    const table = "### Installer exit codes";
    for (const [code, name, how] of [[33, "downgrade", "check_fail downgrade $EX_DOWNGRADE"], [34, "upgrade_rolled_back", "upgrade_fail upgrade_rolled_back $EX_ROLLED_BACK"], [35, "upgrade_rollback_failed", "upgrade_fail upgrade_rollback_failed $EX_ROLLBACK_FAILED"]] as const) {
      expect(row(table, String(code)), `exit ${code}`).toContain(`\`${name}\``);
      expect(installSh, name).toContain(how);
      expect(installSh).toMatch(new RegExp(`EX_[A-Z_]+=${code}\\b`));
    }
    expect(row(table, "35")).toMatch(/stop/);
  });

  it("lists exactly the doctor's checks, with its thresholds, and the backup age, the health wait and the exit codes it names", async () => {
    const { doctorCheckNames, DISK_WARN_FREE, DISK_FAIL_FREE, MEMORY_WARN_FREE, MEMORY_FAIL_FREE, CERT_WARN_DAYS, CERT_FAIL_DAYS, BACKUP_WARN_HOURS } = await import("../../../apps/server/src/admin/doctor.ts");
    const s = body("### 13.1 The doctor");
    expect(firstCells(s).map((c) => c.replaceAll("`", "")).filter((c) => /^[a-z_]+$/.test(c) && c !== "Check")).toEqual([...doctorCheckNames]);
    expect(row("### 13.1 The doctor", "disk")).toContain(`under ${DISK_WARN_FREE * 100}%`);
    expect(row("### 13.1 The doctor", "disk")).toContain(`under ${DISK_FAIL_FREE * 100}%`);
    expect(row("### 13.1 The doctor", "memory")).toContain(`under ${MEMORY_WARN_FREE * 100}%`);
    expect(row("### 13.1 The doctor", "memory")).toContain(`under ${MEMORY_FAIL_FREE * 100}%`);
    expect(row("### 13.1 The doctor", "certificates")).toContain(`under ${CERT_WARN_DAYS} days`);
    expect(row("### 13.1 The doctor", "certificates")).toContain(`under ${CERT_FAIL_DAYS} days`);
    expect(row("### 13.1 The doctor", "backup")).toContain(`${BACKUP_WARN_HOURS} hours`);
    expect(s).toContain(`\`camp server doctor\` exits ${exitCodes.operationFailed}`);
    expect(s).toContain(`\`camp-admin doctor\` exits ${adminCodes.doctorFailed}`);
    const wait = /^READY_WAIT_SECONDS=(\d+)/m.exec(installSh)![1]!;
    expect(body("### 13.2 Upgrade to a named version")).toContain(`up to ${wait} seconds`);
  });

  it("names the files and tags the upgrade makes, and the flags it takes exist", () => {
    const s = body("### 13.2 Upgrade to a named version");
    expect(s).toContain("nomad-server:previous");
    expect(s).toContain("recreates, in this order and only when changed, Postgres");
    expect(s).toContain("`changed`");
    for (const svc of ["postgres", "server", "caddy"]) expect(installSh).toContain(`compose up -d --no-deps ${svc}`);
    expect(installSh).toContain('"$LOCAL_IMAGE:previous"');
    expect(installSh).toContain('PUBLISHED_IMAGE="ghcr.io/onenomad/basecamp-server"');
    expect(s).toContain("ghcr.io/onenomad/basecamp-server");
    for (const flag of ["--version", "--force"]) expect(firstCells(section("#### Installer flags")).map((c) => c.replaceAll("`", ""))).toContain(flag);
  });
});

describe("the install guide: placeholders and secrets", () => {
  const re = /<[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*>/g;
  it("lists exactly the placeholders it uses", () => {
    const table = section("## Placeholders");
    const listed = new Set(firstCells(table).map((c) => c.replaceAll("`", "")).filter((c) => /^<[A-Z][A-Z0-9-]*>$/.test(c)));
    const used = new Set(guide.replace(table, "").match(re) ?? []);
    expect([...used].sort()).toEqual([...listed].sort());
    expect(listed.size).toBeGreaterThan(2);
  });

  it("names the stand-ins as they are today", () => {
    const stand = section("These names are stand-ins today");
    expect(stand).toContain(`\`${brand.productName}\``);
    expect(stand).toContain(`\`${brand.cliCommand}\``);
    expect(stand).toContain(`\`${brand.npmScope}\``);
  });

  it("keeps future commands out of runnable blocks and never prints a secret", () => {
    for (const line of shLines.filter((l) => !l.includes("git clone"))) {
      expect(line, line).not.toMatch(/<[A-Z][A-Z0-9-]*>/); // only a sh-future block or the clone line may hold one
    }
    for (const line of shLines) {
      expect(line, line).not.toMatch(/echo[^|]*\$\{?(CAMP_TOKEN|RESULT|SETUP_URL)|printenv|cat [^|]*secret\.key|cat [^|]*\.env\b/);
    }
  });
});

describe("the install guide: running the CLI on a fresh server", () => {
  const nodeInDockerfile = /^FROM node:([\d.]+)-/m.exec(readFileSync(join(root, "apps/server/Dockerfile"), "utf8"))![1]!;

  it("installs the Node version the server image uses, checked against a SHA-256 for each CPU", () => {
    expect(guide).toContain(`NODE_VERSION=${nodeInDockerfile}`);
    const hashes = [...guide.matchAll(/NODE_SHA256=([0-9a-f]+)/g)].map((m) => m[1]!);
    expect(hashes).toHaveLength(2);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(guide).toContain("sha256sum -c -"); // checked before it is unpacked
  });

  it("keeps the installer's output out of /tmp, where its names would be guessable and readable by every user", () => {
    for (const line of shLines) expect(line, line).not.toMatch(/\/tmp\/nd-/);
    expect(guide).toContain('mkdir -p -m 700 "$RUN_DIR"');
  });

  it("pipes nothing from the network into a shell, and never points the saved login at another folder", () => {
    for (const line of shLines) {
      expect(line, line).not.toMatch(/curl[^|]*\|\s*(sudo\s+)?(sh|bash)\b/);
      expect(line, line).not.toMatch(/CAMP_CONFIG_DIR/); // the default folder is outside every app folder; see section 6.1
    }
  });
});

describe("the install guide: the backup", () => {
  it("has one command that takes all four things a usable backup needs, in a folder only root can read", () => {
    const line = shLines.find((l) => l.includes("pg_dump"));
    expect(line, "a backup command").toBeDefined();
    expect(line).toContain("umask 077"); // the database dump, the env file, and the data and secrets folder:
    expect(line).toContain("docker exec nomad-postgres pg_dump");
    expect(line).toContain("/opt/nomad/.env");
    expect(line).toContain("-C /var/lib/nomad .");
    expect(guide).toMatch(/four things/);
  });
});

describe("the install guide: back up and restore (section 12)", () => {
  const from = guide.indexOf("## 12. Back up and restore");
  const text = guide.slice(from, guide.indexOf("## 13. "));
  const adminLines = [...text.matchAll(/^```sh\n([\s\S]*?)^```/gm)].flatMap((m) => m[1]!.split("\n")).filter((l) => l.includes("camp-admin"));

  it("names every camp-admin option it uses, and the admin command's help lists them", async () => {
    let help = "";
    await runAdmin(["--help"], { stdout: (s) => (help += s), stderr: () => {}, env: {} });
    expect(adminLines.length).toBeGreaterThan(4);
    for (const flag of new Set(adminLines.flatMap((l) => l.match(/--[a-z0-9-]+/g) ?? []))) expect(help, flag).toContain(flag);
    for (const word of ["key export", "key offsite", "restore --from"]) expect(help).toContain(word);
  });

  it("says what the code does: the retention, the cap, the kinds, the locked copy's name and the daily time", () => {
    expect(text).toContain(`${backupDefaults.keepDaily} daily and ${backupDefaults.keepWeekly} weekly`);
    expect(text).toContain(`at ${backupDefaults.dailyAt}`);
    expect(text).toContain(`${SOURCES_CAP_BYTES / 1024 ** 3} GiB`);
    expect(text).toContain(`\`${backupKinds.join("`, `").replace(/`, `(?=[^`]*$)/, "` and `")}\``);
    expect(text).toContain(`<prefix>/${ENVELOPE_NAME}`);
  });

  it("keeps the key off the server and the passphrase off the command line", () => {
    expect(text).toMatch(/No backup holds it/);
    expect(text).toMatch(/off by default/);
    for (const line of adminLines) expect(line, line).not.toMatch(/--passphrase[ =]|--s3-secret[ =]|echo/); // only the -stdin forms, fed by printf
    expect(adminLines.some((l) => l.includes("--passphrase-stdin") && l.startsWith("printf"))).toBe(true);
  });

  it("marks what was not run on two real servers", () => {
    expect(text).toContain("UNVERIFIED:");
  });
});

describe("the install guide: security notes", () => {
  it("states the accepted risk of apps reaching the metadata address and the host's ports", () => {
    const notes = section("### Security notes");
    expect(notes).toContain("169.254.169.254");
    expect(notes).toContain("accepted risk");
    expect(notes).toMatch(/everyone who can deploy is trusted/);
  });
});

describe("the install guide: the firewall", () => {
  it("never changes the server's firewall: Docker's published ports bypass ufw, so it is not the cure", () => {
    for (const line of shLines) expect(line, line).not.toMatch(/ufw (allow|enable|reset|deny|delete)|iptables|nft /);
    expect(guide).toMatch(/Docker publishes ports 80 and 443/);
  });
});

describe("the install guide: the health route", () => {
  it("checks the body, because the route answers 200 when it is degraded and curl -f cannot see that", () => {
    const checks = shLines.filter((l) => l.includes("/v1/health"));
    expect(checks.length).toBeGreaterThan(0);
    for (const l of checks) expect(l, l).toMatch(/\$\(curl|\|\s*grep -q '"status":"ok"'/); // a capture, whose body the next line checks, or a pipe into the check
    expect(shLines.some((l) => /grep -q '"status":"ok"'/.test(l) && l.includes("HEALTH"))).toBe(true);
  });
});

describe("the install guide: tokens", () => {
  it("never runs a command that creates a token without capturing the secret", () => {
    const creating = shLines.filter((l) => /token create/.test(l));
    expect(creating.length).toBeGreaterThan(0);
    for (const l of creating) expect(l, l).toMatch(/^[A-Z_]+="\$\(.*token create.*\)"$/); // a bare run prints the secret into the agent's transcript
  });
});

describe("the sample app", () => {
  it("has its files, and a README of at most three lines", () => {
    const pkg = JSON.parse(readFileSync(join(sampleDir, "package.json"), "utf8")) as { scripts: { start: string }; dependencies?: object };
    expect(pkg.scripts.start).toBe("node server.js");
    expect(pkg.dependencies).toBeUndefined();
    expect(readFileSync(join(sampleDir, "README.md"), "utf8").trim().split("\n").length).toBeLessThanOrEqual(3);
    expect(readFileSync(join(sampleDir, "server.js"), "utf8").split("\n").length).toBeLessThan(40);
  });

  it("starts with plain node on PORT and answers / and /health", async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    const child = spawn(process.execPath, ["server.js"], { cwd: sampleDir, env: { ...process.env, PORT: String(port) } });
    try {
      await new Promise<void>((ok, bad) => {
        child.stdout.on("data", (d: Buffer) => { if (String(d).includes("listening")) ok(); });
        child.on("error", bad);
        child.on("exit", () => bad(new Error("sample app exited")));
      });
      const home = await fetch(`http://127.0.0.1:${port}/`);
      expect(home.status).toBe(200);
      expect(await home.text()).toContain("hello from sample-app v1");
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
    } finally {
      child.kill();
    }
  });

  it("is edited by the guide's sed commands the way the guide says", () => {
    let src = readFileSync(join(sampleDir, "server.js"), "utf8");
    const edits = [...guide.matchAll(/sed -i 's\/([^/]+)\/([^/]+)\/' server\.js/g)].map((m) => [m[1]!, m[2]!] as const);
    expect(edits).toHaveLength(3);
    for (const [from, to] of edits) {
      expect(src, from).toContain(from); // the search text exists, so the edit changes something
      src = src.replace(from, to);
    }
    expect(src).toContain('const VERSION = "v3";');
    expect(src).toContain("const port = 4000;");
  });
});

describe("the install guide: Next.js apps and cron jobs (task 5.6)", () => {
  // `section` stops at the first `# on the CLI machine` comment line of a code block, so these two read up to the next heading.
  const between = (from: string, to: string) => guide.slice(guide.indexOf(from), guide.indexOf(to));
  const next = () => between("### 7.5 Next.js apps", "### 7.6 Cron jobs");
  const cron = () => between("### 7.6 Cron jobs", "## 8. When a deploy fails");

  it("states the skew window's limits and default as the schema has them, and that the CLI flag exists", async () => {
    const { appLimits, defaultSkewProtectionMinutes } = await import("@onenomad/schema/entities/app");
    expect(next()).toContain(`${defaultSkewProtectionMinutes} minutes by default`);
    expect(next()).toContain(`${appLimits.skewProtectionMinutes.min} to ${appLimits.skewProtectionMinutes.max}`);
    const r = await runCli(["apps", "set", "--help"], {});
    expect(r.stdout).toContain("--skew-window <minutes>");
  });

  it("states the cache cap and how often it is checked as the server has them", async () => {
    const { NEXT_CACHE_CAP_BYTES, NEXT_CACHE_UPKEEP_MS } = await import("../../../apps/server/src/deploy/next-cache.ts");
    expect(NEXT_CACHE_CAP_BYTES).toBe(1024 ** 3);
    expect(next()).toContain("1 GiB");
    expect(next()).toContain(`every ${NEXT_CACHE_UPKEEP_MS / 3_600_000} hours`);
  });

  it("states the cron limits, the run outcomes, the sources and the secret's name as the schema has them", async () => {
    const { cronLimits, cronOutcomes, cronSources, CRON_SECRET_ENV } = await import("@onenomad/schema/entities/cron");
    const s = cron();
    expect(s).toContain(`At most ${cronLimits.jobsPerApp} jobs per app`);
    expect(s).toContain(`1 to ${cronLimits.timeoutMaxSeconds} seconds, ${cronLimits.timeoutDefaultSeconds} by default`);
    expect(s).toContain(`Runs are kept ${cronLimits.keepRunsDays} days`);
    for (const outcome of cronOutcomes.filter((o) => o !== "running")) expect(s, outcome).toContain(`\`${outcome}\``);
    for (const source of cronSources) expect(s, source).toContain(`\`${source}\``);
    expect(s).toContain(`\`${CRON_SECRET_ENV}\``);
    expect(s).toContain("Bearer");
  });

  it("names schedule forms the server accepts, reads them in UTC by default, and every cron subcommand it shows exists", async () => {
    const { parseSchedule, nextRun } = await import("@onenomad/schema/entities/cron-schedule");
    for (const form of ["@hourly", "@daily", "@weekly", "@monthly", "@yearly", "*/15 * * * *", "0 9 * * 1-5"]) expect(() => parseSchedule(form), form).not.toThrow();
    for (const form of ["@hourly", "@daily", "@weekly", "@monthly", "@yearly"]) expect(cron(), form).toContain(form);
    expect(nextRun("0 5 * * *", "UTC", new Date("2026-01-01T00:00:00Z"))?.toISOString()).toBe("2026-01-01T05:00:00.000Z");
    expect(cron()).toMatch(/read in UTC/);
    const help = await runCli(["cron", "--help"], {});
    for (const sub of new Set([...cron().matchAll(/^camp cron (\w+)/gm)].map((m) => m[1]!))) expect(help.stdout, sub).toContain(sub);
  });

  it("keeps the Vercel guide's camp commands and numbers true: every command is accepted by the CLI", async () => {
    const vercel = readFileSync(join(root, "docs/guides/vercel.md"), "utf8");
    const { appLimits } = await import("@onenomad/schema/entities/app");
    const { NEXT_CACHE_CAP_BYTES } = await import("../../../apps/server/src/deploy/next-cache.ts");
    expect(vercel).toContain(`${NEXT_CACHE_CAP_BYTES / 1024 ** 3} GiB`);
    expect(vercel).toContain("0 turns it off");
    expect(appLimits.skewProtectionMinutes.min).toBe(0);
    const inline = [...vercel.matchAll(/`(camp [^`.]+)`/g)].map((m) => m[1]!);
    const fenced = [...vercel.matchAll(/^ *```sh\n([\s\S]*?)^ *```/gm)].flatMap((m) => m[1]!.split("\n")).map((l) => l.trim()).filter((l) => l.startsWith("camp "));
    const fake = await startFakeServer((_req, res) => sendJson(res, 404, apiError("not_found")));
    try {
      for (const command of [...inline, ...fenced]) {
        const argv = words(command.replace(/ \.\.\.$/, "").replace(/<[^>]*>/g, "x").replace(/"?\$[A-Z_]+"?/g, "x").replace(/\s\|.*$/, "")).slice(1);
        if (argv[0] === "env" && argv[1] === "set") argv.push("--dry-run");
        const r = await runCli(argv, { env: { CAMP_SERVER: fake.url, CAMP_TOKEN: `${brand.tokenPrefix}x`.padEnd(24, "x") }, stdinText: "x" });
        const usage = r.code === 2 && /unknown (option|command)|missing required argument|too many arguments|argument missing|required option|invalid argument|excess arguments/i.test(r.stderr);
        expect(usage, `${command}\n${r.stderr}`).toBe(false);
      }
    } finally {
      await fake.close();
    }
    expect(inline.length + fenced.length).toBeGreaterThan(5);
  });

  it("describes the vercel.json shape the server reads", async () => {
    const { parseVercelCrons } = await import("../../../apps/server/src/cron/vercel-json.ts");
    const example = /\{"crons": \[\{[^`]*\}\]\}/.exec(cron())?.[0];
    expect(example, "the vercel.json example").toBeDefined();
    expect(parseVercelCrons(example!, new Date("2026-01-01T00:00:00Z"))).toEqual({ crons: [{ path: "/api/x", schedule: "0 5 * * *" }], warnings: [] });
  });
});

describe("the install guide: databases and buckets (task 6.7)", () => {
  const between = (from: string, to: string) => guide.slice(guide.indexOf(from), guide.indexOf(to));
  const databases = () => between("### 7.7 Databases", "### 7.8 Buckets");
  const buckets = () => between("### 7.8 Buckets", "## 8. When a deploy fails");

  it("states the databases' kinds, versions, memory and limits as the schema has them, and the variables it injects", async () => {
    const { postgresVersions, defaultPostgresVersion, redisVersions, redisMemoryDefaultMb, serviceLimits } = await import("@onenomad/schema/entities/service");
    const s = databases();
    expect(s).toContain(`\`--major ${postgresVersions.slice(0, -1).join("`, `")}\` or \`${postgresVersions.at(-1)}\` (default \`${defaultPostgresVersion}\`)`);
    expect(s).toContain(`only major is \`${redisVersions[0]}\``);
    expect(s).toContain(`${serviceLimits.memoryMinMb} to ${serviceLimits.memoryMaxMb}`);
    expect(s).toContain(`default is ${serviceLimits.memoryDefaultMb} for Postgres and ${redisMemoryDefaultMb} for Redis`);
    expect(s).toContain(`An account may have ${serviceLimits.perAccount} databases`);
    expect(s).toContain("`DATABASE_URL`");
    expect(s).toContain("`REDIS_URL`");
    expect(s).toContain("Valkey 9");
    expect(s).toMatch(/Previews share the production database in version 1/);
    expect(s).toContain("never_public");
  });

  it("names the variables the server really injects, and the platform key words of a bucket", async () => {
    const { bucketVariables } = await import("../../../apps/server/src/buckets/env.ts");
    const { bucketLimits } = await import("@onenomad/schema/entities/bucket");
    const { GARAGE_REGION } = await import("../../../apps/server/src/buckets/garage-ops.ts");
    const s = buckets();
    const vars = bucketVariables({ prefix: "S3", alias: "nd-x", endpoint: "https://s3.test", accessKeyId: "k", secret: "v", public: true }, true).map((v) => v.key);
    for (const name of vars) expect(s, name).toContain(`\`${name}\``);
    expect(bucketVariables({ prefix: "MEDIA", alias: "nd-x", endpoint: "e", accessKeyId: "k", secret: "v", public: false }, true).map((v) => v.key)).toEqual(["MEDIA_ENDPOINT", "MEDIA_REGION", "MEDIA_BUCKET", "MEDIA_ACCESS_KEY_ID", "MEDIA_SECRET_ACCESS_KEY", "MEDIA_FORCE_PATH_STYLE"]);
    expect(s).toContain(`\`S3_REGION\` is \`${GARAGE_REGION}\``);
    expect(s).toContain(`at most ${bucketLimits.perAccount} buckets an account`);
    expect(s).toMatch(/Use path-style addressing/);
    expect(s).toContain("Virtual-hosted style");
    expect(s).toContain("`S3_PUBLIC_URL/<key>`");
  });

  it("only shows db and buckets subcommands and flags the CLI has", async () => {
    for (const group of ["db", "buckets"] as const) {
      const text = group === "db" ? databases() : buckets();
      const help = await runCli([group, "--help"], {});
      for (const sub of new Set([...text.matchAll(new RegExp(`^camp ${group} (\\w+)`, "gm"))].map((m) => m[1]!))) expect(help.stdout, `${group} ${sub}`).toContain(sub);
    }
    const create = await runCli(["db", "create", "--help"], {});
    for (const flag of ["--kind", "--major", "--memory"]) expect(create.stdout, flag).toContain(flag);
    const pub = await runCli(["db", "public", "--help"], {});
    expect(pub.stdout).toContain("--on");
    const attach = await runCli(["buckets", "attach", "--help"], {});
    expect(attach.stdout).toContain("--as <prefix>");
    const rm = await runCli(["buckets", "rm", "--help"], {});
    expect(rm.stdout).toContain("--force");
  });

  it("names the MCP tools that exist, and the dashboard page", async () => {
    const { createTools } = await import("@onenomad/mcp/tools");
    const known = new Set(createTools().map((t) => t.name));
    for (const m of [...databases().matchAll(/`([a-z]+(?:_[a-z]+)+)`/g), ...buckets().matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)]) {
      if (/^(list|get|create|attach|detach|restart|delete|run|restore)_[a-z]+$/.test(m[1]!)) expect(known.has(m[1]!), m[1]).toBe(true);
    }
    expect(databases()).toContain("Storage page");
    expect(buckets()).toContain("Storage page");
  });
});
