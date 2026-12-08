import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// install.sh --version (task 7.5) in a plain Linux container: the version rules and what is refused before anything is touched. No server is
// installed: `docker` is a stub that answers like a running server of version 0.2.0. The real upgrade, and its rollback, are in upgrade.e2e.test.ts.

const installDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../install");
const image = "node:24.23.0-bookworm-slim";
beforeAll(() => { spawnSync("docker", ["pull", "-q", image], { encoding: "utf8" }); }, 120_000);

interface Result { code: number; out: string; err: string; json: Record<string, unknown> }
function sh(script: string): Result {
  const r = spawnSync("docker", ["run", "--rm", "-v", `${installDir}:/install:ro`, image, "sh", "-c", script], { encoding: "utf8" });
  const out = r.stdout.trim();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(out.split("\n").at(-1) ?? "") as Record<string, unknown>; } catch { /* not JSON */ }
  return { code: r.status ?? -1, out, err: r.stderr, json };
}

describe("version comparison", () => {
  const cmp = (a: string, b: string) => sh(`CAMP_INSTALL_SOURCE_ONLY=1; export CAMP_INSTALL_SOURCE_ONLY; . /install/install.sh; version_cmp ${a} ${b}`).out;
  it("orders numbers as numbers, and a suffix below the same number without one", () => {
    expect(cmp("0.2.0", "0.1.0")).toBe("1");
    expect(cmp("0.1.0", "0.2.0")).toBe("-1");
    expect(cmp("0.1.0", "0.1.0")).toBe("0");
    expect(cmp("0.10.0", "0.9.0")).toBe("1");
    expect(cmp("1.0.0", "0.99.9")).toBe("1");
    expect(cmp("0.1.0", "0.1.0-rc1")).toBe("1");
    expect(cmp("0.1.0-rc1", "0.1.0")).toBe("-1");
    expect(cmp("0.1.0-rc2", "0.1.0-rc1")).toBe("1");
  });

  it("accepts three numbers with an optional suffix, and nothing else", () => {
    const ok = (v: string) => sh(`CAMP_INSTALL_SOURCE_ONLY=1; export CAMP_INSTALL_SOURCE_ONLY; . /install/install.sh; version_ok '${v}' && echo yes || echo no`).out;
    expect(ok("0.1.0")).toBe("yes");
    expect(ok("12.0.3-rc1")).toBe("yes");
    for (const bad of ["0.1", "0.1.0.0", "latest", "", "v0.1.0", "0.1.0+b1", "1..2", ".1.0", "0.1.0 ; rm"]) expect(ok(bad), bad).toBe("no");
  });
});

// A server installed here, as far as the upgrade's first checks can tell: the saved settings, the "started" marker, and a docker that says the
// server runs version 0.2.0. A checkout with a Dockerfile to build from.
const installed = `
set -e
mkdir -p /opt/nomad /var/lib/nomad /src/apps/server
printf 'CAMP_NAME=nomad\\nCAMP_IMAGE=nomad-server:0.2.0\\nCAMP_DATA_DIR=/var/lib/nomad\\nCAMP_POSTGRES_PASSWORD=x\\n' > /opt/nomad/.env
touch /opt/nomad/.started
touch /src/apps/server/Dockerfile
printf '{\\n  "name": "x",\\n  "version": "0.3.0",\\n}\\n' > /src/package.json
cat > /usr/local/bin/docker <<'STUB'
#!/bin/sh
case "$1" in
  info) exit 0 ;;
  inspect) case "$*" in *Labels*) echo "$DOCKER_LABEL" ;; *) echo true ;; esac ;;
  exec) echo '{"status":"ok","version":"'"\${SERVER_SAYS:-0.2.0}"'","checks":{}}' ;;
esac
STUB
chmod +x /usr/local/bin/docker
cat > /usr/local/bin/curl <<'STUB'
#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done
echo "$url" >> /tmp/curl.log
[ -z "$CURL_FAIL" ] || exit 22
case "$url" in
  */image-digest) echo "ghcr.io/onenomad-llc/basecamp-server@sha256:$CURL_DIGEST" > "$out" ;;
  */SHA256SUMS)
    (cd /install && sha256sum compose.yml camp-admin install.sh) > "$out"
    # CURL_DIGEST=<64 hex digits>: a release that has an image-digest file; without it, one from before they existed.
    [ -z "$CURL_DIGEST" ] || { echo "ghcr.io/onenomad-llc/basecamp-server@sha256:$CURL_DIGEST" > /tmp/image-digest; (cd /tmp && sha256sum image-digest) >> "$out"; }
    [ "$CURL_SUMS" != wrong ] || sed -i 's/^[0-9a-f]\\{64\\}/0000000000000000000000000000000000000000000000000000000000000000/' "$out"
    [ "$CURL_SUMS" != incomplete ] || sed -i '/camp-admin/d' "$out" ;;
  *) cp "/install/$(basename "$url")" "$out" ;;
esac
STUB
chmod +x /usr/local/bin/curl
set +e
`;
// `env`: variables for the curl stub (CURL_FAIL, CURL_SUMS: wrong or incomplete) and the docker stub (DOCKER_LABEL, SERVER_SAYS).
const upgrade = (args: string, env = "") => sh(`${installed} ${env} sh /install/install.sh --json ${args}`);

describe("the kept copy of the installer", () => {
  it("is replaced by the one downloaded for a published version, also when the kept copy is what is running", () => {
    // camp-admin upgrade runs the kept copy, so $0 is that file: it must still end as the downloaded one, or the installer would never move on.
    const r = sh(`mkdir -p /opt/x /tmp/f && echo 'echo new' > /tmp/f/install.sh
printf '%s\\n' 'CAMP_INSTALL_SOURCE_ONLY=1; export CAMP_INSTALL_SOURCE_ONLY; . /install/install.sh' 'INSTALL_DIR=/opt/x; FETCH_DIR=/tmp/f; keep_installer; FETCH_DIR=' > /opt/x/install.sh
sh /opt/x/install.sh && cmp /tmp/f/install.sh /opt/x/install.sh && test -x /opt/x/install.sh && echo same`);
    expect(r.out, r.err).toBe("same");
  });
});

describe("install.sh --version", () => {
  it("refuses what is not a version, --force alone, and a change of address, with exit 2", () => {
    const bad = sh("sh /install/install.sh --json --version latest --dry-run");
    expect(bad.code).toBe(2);
    expect(bad.json).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(sh("sh /install/install.sh --json --force").code).toBe(2);
    const addr = upgrade("--version 0.3.0 --public-url https://203.0.113.7 --dry-run"); // installed: an upgrade, which cannot move the server
    expect(addr.code).toBe(2);
    expect(addr.err).toContain("cannot also change its address");
  });

  it("needs an installed server, and says so", () => {
    const r = sh("sh /install/install.sh --json --version 0.2.0 --build-from /nonexistent --dry-run");
    expect(r.code).toBe(2);
    expect(r.err).toContain("no installed server here to upgrade");
  });

  it("refuses a version older than the running one with exit 33, naming --force, and changes nothing", () => {
    const r = upgrade("--version 0.1.0 --build-from /src --dry-run");
    expect(r.code, r.err).toBe(33);
    expect(r.json).toMatchObject({ ok: false, dryRun: true, error: { code: "downgrade" } });
    expect(r.err).toContain("older than the running 0.2.0");
    expect(r.err).toContain("--force");
    const real = upgrade("--version 0.1.0 --build-from /src");
    expect(real.code, real.err).toBe(33);
  });

  it("takes the running version from the container's image label, not from what the server says about itself", () => {
    const lying = upgrade("--version 0.1.0 --build-from /src --dry-run", "DOCKER_LABEL=0.2.0 SERVER_SAYS=0.0.1");
    expect(lying.code, lying.err).toBe(33);
    expect(lying.err).toContain("older than the running 0.2.0");
    const nolabel = upgrade("--version 0.1.0 --build-from /src --dry-run", "SERVER_SAYS=0.2.0");
    expect(nolabel.code, nolabel.err).toBe(33);
  });

  it("with --force, a dry run plans the downgrade: backup, build, previous tag, only the server, rollback", () => {
    const r = upgrade("--version 0.1.0 --build-from /src --force --dry-run");
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ ok: true, dryRun: true, upgrade: { from: "0.2.0", to: "0.1.0", mode: "build", image: "nomad-server:0.1.0" } });
    const plan = (r.json.plan as string[]).join("\n");
    expect(plan).toContain("build the server image nomad-server:0.1.0");
    expect(plan).toContain("nomad-server:previous");
    expect(plan).toContain("write /opt/nomad/builder-firewall.sh again and run it");
    expect(plan).toContain("recreate the server container");
    // In the order of the real run: every image first, the backup last before anything is replaced.
    const at = (text: string) => { expect(plan).toContain(text); return plan.indexOf(text); };
    expect(at("build the server image")).toBeLessThan(at("pull every image the new compose.yml names"));
    expect(at("pull every image the new compose.yml names")).toBeLessThan(at("save the platform database"));
    expect(at("save the platform database")).toBeLessThan(at("put the new version's compose.yml in place"));
    expect(r.json.changed).toEqual(["server"]);
    expect(plan).toContain(`exit 34`);
  });

  it("plans a newer version from a checkout, warns when the checkout says another version, and a pull when only --version is given", () => {
    const built = upgrade("--version 0.4.0 --build-from /src --dry-run");
    expect(built.code, built.err).toBe(0);
    expect(built.json).toMatchObject({ upgrade: { from: "0.2.0", to: "0.4.0", mode: "build" } });
    expect(built.err).toContain("the checkout's package.json says version 0.3.0");
    const pulled = upgrade("--version 0.3.0 --dry-run");
    expect(pulled.code, pulled.err).toBe(0);
    expect(pulled.json).toMatchObject({ upgrade: { to: "0.3.0", mode: "pull", image: "ghcr.io/onenomad-llc/basecamp-server:0.3.0" } });
    expect(pulled.err).toContain("checked them against https://github.com/OneNomad-LLC/basecamp/releases/download/v0.3.0/SHA256SUMS");
    const digest = "cd".repeat(32);
    const pinned = upgrade("--version 0.3.0 --dry-run", `CURL_DIGEST=${digest}`);
    expect(pinned.code, pinned.err).toBe(0);
    expect(pinned.json).toMatchObject({ upgrade: { mode: "pull", image: `ghcr.io/onenomad-llc/basecamp-server@sha256:${digest}` } });
    expect(pinned.err).toContain("the server image is pinned by digest");
    expect(pulled.err).toContain("warning: release v0.3.0 has no image-digest file");
    const given = upgrade("--version 0.3.0 --image registry.example.test/x:0.3.0 --dry-run");
    expect(given.json).toMatchObject({ upgrade: { mode: "pull", image: "registry.example.test/x:0.3.0" } });
  });

  it("fetches and checks the release's files in a dry run too, and reports a failure instead of skipping it", () => {
    const wrong = upgrade("--version 0.3.0 --dry-run", "CURL_SUMS=wrong");
    expect(wrong.code).toBe(20);
    expect(wrong.err).toContain("FAIL  files_checksum");
    expect(upgrade("--version 0.3.0 --dry-run", "CURL_SUMS=incomplete").err).toContain("FAIL  files_checksum");
    const gone = upgrade("--version 0.3.0 --dry-run", "CURL_FAIL=1");
    expect(gone.code).toBe(20);
    expect(gone.err).toContain("FAIL  files_missing");
    // Not for a build (its files are the checkout's) and not for an image of the caller's own.
    expect(upgrade("--version 0.3.0 --build-from /src --dry-run", "CURL_FAIL=1").code).toBe(0);
    expect(upgrade("--version 0.3.0 --image registry.example.test/x:0.3.0 --dry-run", "CURL_FAIL=1").code).toBe(0);
  });

  it("is a rebuild when the same version is asked for", () => {
    const r = upgrade("--version 0.2.0 --build-from /src --dry-run");
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("version 0.2.0 is already running");
  });
});

// The upgrade for real, against a docker that keeps just enough state for it: every call goes to /tmp/docker.log, the server "runs" the image
// CAMP_IMAGE named when it was last started, the old one (0.2.0) is healthy, and the new one answers its health check with what /tmp/new-server
// holds: "healthy running 0", "starting running 0" (never ready) or "unhealthy exited 0" (dead at once).
const statefulDocker = `
cat > /usr/local/bin/docker <<'STUB'
#!/bin/sh
echo "$*" >> /tmp/docker.log
running="$(cat /tmp/running 2>/dev/null || echo nomad-server:0.2.0)"
version="$(echo "$running" | cut -d: -f2)"
case "$1" in
  inspect)
    for last in "$@"; do :; done
    state="healthy running 0"
    if [ "$last" = nomad-server ] && [ "$running" != nomad-server:0.2.0 ]; then state="$(cat /tmp/new-server)"; fi
    case "$*" in
      *RestartCount*) echo "$state" ;;
      *Health.Status*) echo "$state" | cut -d' ' -f1 ;;
      *State.Running*) echo true ;;
      *'{{.Image}}'*) echo "sha256:id-of-$running" ;;
      *Config.Labels*) echo "$version" ;;
      *Config.Image*) echo postgres:17.6-alpine ;;
    esac ;;
  exec)
    case "$*" in
      *pg_dump*) echo dump ;;
      *v1/health*) [ "$(docker inspect -f '{{.State.Health.Status}}' nomad-server)" != healthy ] || echo '{"status":"ok","version":"'"$version"'"}' ;;
    esac ;;
  compose)
    case "$*" in *" up -d --no-deps server")
      sed -n 's/^CAMP_IMAGE=//p' /opt/nomad/.env > /tmp/running
      # The moment the server is replaced is when a test takes the terminal away: the reader of the installer's stderr dies here.
      if [ -f /tmp/reader.pid ]; then kill "$(cat /tmp/reader.pid)"; rm /tmp/reader.pid; sleep 0.5; fi ;;
    esac ;;
  network) case "$*" in *nomad-apps*) echo 172.31.0.0/16 ;; *) echo 172.30.0.0/16 ;; esac ;;
esac
exit 0
STUB
echo "healthy running 0" > /tmp/new-server
`;
/** `update`: the files in the data folder's update/, by name; `systemctl`: what the stand-in systemctl was asked; `notes`: the lines the script wrote to /tmp/notes. */
interface RealRun { code: number; out: string; err: string; docker: string[]; env: string; files: string[]; dumps: string[]; log: string; iptables: string[]; update: Record<string, string>; systemctl: string[]; units: string; notes: string[]; json: Record<string, unknown> }
/** Runs \`script\` on the installed server above (it leaves the installer's exit code in $code, its stdout in /tmp/out and its stderr in /tmp/err) and reports what it left. */
function realRun(script: string): RealRun {
  const r = sh(`${installed} ${statefulDocker} export CAMP_INSTALL_BUILDER_HOST_RULES=skip
${script}
for part in code out err docker env files dumps log iptables update systemctl units notes; do
  echo "@@$part"
  case $part in
    code) echo "$code" ;; out) cat /tmp/out ;; err) cat /tmp/err ;; docker) grep -v '^inspect ' /tmp/docker.log ;; env) cat /opt/nomad/.env ;;
    files) ls -A /opt /opt/nomad ;; dumps) ls /var/lib/nomad/backups ;; log) cat /opt/nomad/upgrade-interrupted.log 2>/dev/null ;; iptables) cat /tmp/iptables.log 2>/dev/null ;;
    update) for f in /var/lib/nomad/data/update/*; do [ -e "$f" ] || continue; echo "@file $(basename "$f")"; cat "$f"; done ;;
    systemctl) cat /tmp/systemctl.log 2>/dev/null ;; units) cat /etc/systemd/system/nomad-updater.* 2>/dev/null ;; notes) cat /tmp/notes 2>/dev/null ;;
  esac
done`);
  const parts: Record<string, string[]> = {};
  let name = "";
  for (const line of r.out.split("\n")) { if (line.startsWith("@@")) parts[(name = line.slice(2))] = []; else parts[name]?.push(line); }
  const part = (n: string) => (parts[n] ?? []).join("\n").trim();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(part("out").split("\n").at(-1) ?? "") as Record<string, unknown>; } catch { /* not JSON */ }
  const update: Record<string, string> = {};
  let file = "";
  for (const line of parts.update ?? []) { if (line.startsWith("@file ")) update[(file = line.slice(6))] = ""; else if (file) update[file] = `${update[file] ?? ""}${line}\n`; }
  for (const f of Object.keys(update)) update[f] = update[f]!.trim();
  const lines = (n: string) => part(n).split("\n").filter(Boolean);
  return { code: Number(part("code") || -1), out: part("out"), err: part("err"), docker: part("docker").split("\n"), env: part("env"), files: part("files").split("\n"), dumps: part("dumps").split("\n"), log: part("log"), iptables: part("iptables").split("\n"), update, systemctl: lines("systemctl"), units: part("units"), notes: lines("notes"), json };
}
const installer = "sh /install/install.sh --json --version 0.3.0 --build-from /src >/tmp/out 2>/tmp/err";
// The same in the background, until the new server container has been started (the stub's log says so) and the installer waits for its health.
const untilSwitched = `${installer} &
pid=$!
n=0; until grep -q 'up -d --no-deps server' /tmp/docker.log 2>/dev/null || [ $n -gt 150 ]; do sleep 0.2; n=$((n + 1)); done; sleep 1`;

describe("install.sh --version, for real", () => {
  it("keeps only the newest 5 saved copies of the database after a successful upgrade, as an install does", () => {
    const r = realRun(`mkdir -p /var/lib/nomad/backups; for d in 20250101 20250102 20250103 20250104 20250105; do echo x > /var/lib/nomad/backups/nomad-$d-000000.dump; done
${installer}; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.dumps).toHaveLength(5);
    expect(r.dumps.filter((d) => /^nomad-20250101/.test(d)), "the oldest is gone").toEqual([]);
  });

  it("saves the database after the new image is built, immediately before the server is replaced", () => {
    const r = realRun(`${installer}; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ ok: true, upgraded: true, fromVersion: "0.2.0", version: "0.3.0", changed: ["server"] });
    const at = (text: string) => { const i = r.docker.findIndex((l) => l.includes(text)); expect(i, `${text}\n${r.docker.join("\n")}`).toBeGreaterThanOrEqual(0); return i; };
    // The old image is kept before the build can move its tag; the old server serves until the switch, so the copy a rollback restores is made last.
    expect(at("tag sha256:id-of-nomad-server:0.2.0 nomad-server:previous")).toBeLessThan(at("build "));
    expect(at("build ")).toBeLessThan(at("pg_dump"));
    expect(at("pg_dump")).toBeLessThan(at("up -d --no-deps server"));
    expect(r.docker.slice(at("pg_dump") + 1, at("up -d --no-deps server")), "nothing between the backup and the switch").toEqual([]);
    expect(r.env).toContain("CAMP_IMAGE=nomad-server:0.3.0");
    expect(r.env, "the host level is written before the server is recreated, so it starts at it").toContain("CAMP_HOST_LEVEL=2");
    expect(r.files, "nothing of the way back is left after a finished upgrade").not.toContain(".upgrading");
    // realRun sets CAMP_INSTALL_BUILDER_HOST_RULES=skip: no firewall script, no iptables, and a warning that says so.
    expect(r.err).toContain("CAMP_INSTALL_BUILDER_HOST_RULES=skip");
    expect(r.files).not.toContain("builder-firewall.sh");
    // No systemd in the container either: no updater, nothing that tells the server one is there, and a warning that says so.
    expect(r.err).toContain("no systemd here: the dashboard cannot update this server");
    expect(r.files).not.toContain("updater.sh");
    expect(r.update).toEqual({});
  });

  it("writes the firewall script again and runs it, so a server installed before a rule existed gets it: apps and the metadata range", () => {
    // An iptables that records what it is asked and says no rule is there yet (-C fails), so each one is added.
    const r = realRun(`unset CAMP_INSTALL_BUILDER_HOST_RULES
printf '#!/bin/sh\\necho "$*" >> /tmp/iptables.log\\ncase " $* " in *" -C "*) exit 1 ;; esac\\n' > /usr/local/bin/iptables; chmod +x /usr/local/bin/iptables
${installer}; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.files).toContain("builder-firewall.sh");
    for (const p of ["tcp", "udp"]) expect(r.iptables).toContain(`-w -I DOCKER-USER 1 -s 172.31.0.0/16 -d 169.254.0.0/16 -p ${p} ! --dport 53 -j DROP`);
    expect(r.iptables).toContain("-w -I DOCKER-USER 1 -i bb-nomad-build -d 169.254.0.0/16 -j DROP"); // the builder's own rules too
    expect(r.iptables.filter((l) => l.includes("172.31.0.0/16") && l.includes(" -I ")), "only the link-local range is closed to apps").toHaveLength(2);
    expect(r.err).toContain("apps cannot reach the cloud metadata address");
  });

  // What every rollback below must have done, in this order, and left behind.
  const expectOldVersionBack = (r: RealRun, dump: string) => {
    const at = (text: string) => { const i = r.docker.findIndex((l) => l.includes(text)); expect(i, `${text}\n${r.docker.join("\n")}`).toBeGreaterThanOrEqual(0); return i; };
    expect(at("rm -f nomad-server")).toBeLessThan(at(`cp /var/lib/nomad/backups/${dump} nomad-postgres:/tmp/upgrade.dump`));
    const started = r.docker.flatMap((l, i) => (l.endsWith("up -d --no-deps server") ? [i] : []));
    expect(started, "the new server, then the old one").toHaveLength(2);
    expect(at("tag nomad-server:previous nomad-server:0.2.0")).toBeLessThan(started[1]!);
    expect(at("nomad-postgres:/tmp/upgrade.dump")).toBeLessThan(started[1]!);
    expect(r.env).toContain("CAMP_IMAGE=nomad-server:0.2.0");
    expect(r.files).not.toContain(".upgrading");
    expect(r.json).toMatchObject({ ok: false, error: { code: "upgrade_rolled_back" }, upgrade: { from: "0.2.0", to: "0.3.0", rolledBack: true } });
  };

  it("puts the old version back when it is interrupted after the switch (HUP while it waits for the new server), with exit 34", () => {
    const r = realRun(`echo "starting running 0" > /tmp/new-server
${untilSwitched}
kill -HUP $pid; wait $pid; code=$?`);
    expect(r.code, r.err).toBe(34);
    expectOldVersionBack(r, r.dumps[0]!);
    expect(r.err).toContain("The upgrade stopped half way (status 129)");
    expect(r.err).toContain("is running again with its database as it was just before the switch");
    expect(r.err).not.toContain("again is safe"); // not the advice for a run that replaced nothing
    expect(r.files, "the lock is released after the rollback").not.toContain("nomad.lock");
  });

  it("does the same when the terminal goes away with no signal (a broken pipe), and says what it did in a file", () => {
    // The installer's stderr is a pipe whose reader the stub kills as the server is replaced: the next message cannot be written.
    const r = realRun(`mkfifo /tmp/errpipe; cat /tmp/errpipe > /tmp/err & echo $! > /tmp/reader.pid
sh /install/install.sh --json --version 0.3.0 --build-from /src >/tmp/out 2>/tmp/errpipe; code=$?`);
    expect(r.code, r.err + r.log).toBe(34);
    expectOldVersionBack(r, r.dumps[0]!);
    expect(r.log).toContain("putting the old version back");
    expect(r.log).toContain("is running again");
  });

  it("after an upgrade that was killed outright, a re-run keeps the old image and the database copy that one saved as the way back", () => {
    const r = realRun(`echo "starting running 0" > /tmp/new-server
${untilSwitched}
kill -9 $pid; wait $pid; cat /opt/nomad/.upgrading > /tmp/note; : > /tmp/docker.log
echo "unhealthy exited 0" > /tmp/new-server
sh /install/install.sh --version 0.3.0 --build-from /src --dry-run 2>&1 | grep 'would: ' >> /tmp/note
${installer}; code=$?; cat /tmp/note >> /tmp/err`);
    // The first run left the new image in the container and in the env file; the second fails its health check and must go back past both.
    expect(r.code, r.err).toBe(34);
    expect(r.dumps, "the copy from before the first attempt, and one of the half-upgraded state").toHaveLength(2);
    expect(r.err).toContain(`dump=/var/lib/nomad/backups/${r.dumps[0]}`); // the note the killed run left
    expect(r.err).toContain("would: leave nomad-server:previous as it is"); // and the dry run in between says the same
    expect(r.err).toContain(`would: a rollback puts back /var/lib/nomad/backups/${r.dumps[0]} all the same`);
    expect(r.err).toContain("an earlier upgrade from version 0.2.0 did not finish");
    expect(r.docker.filter((l) => /^tag \S+ nomad-server:previous$/.test(l)), "previous still names the image from before the first attempt").toEqual([]);
    expectOldVersionBack(r, r.dumps[0]!);
    expect((r.json.upgrade as { backup: string }).backup).toBe(`/var/lib/nomad/backups/${r.dumps[1]}`);
  });

  it("and a note more than a day old is not used: the server may have run since, and its database must not go back that far", () => {
    const r = realRun(`echo "starting running 0" > /tmp/new-server
${untilSwitched}
kill -9 $pid; wait $pid
echo "unhealthy exited 0" > /tmp/new-server; touch -d '2 days ago' /opt/nomad/.upgrading
sh /install/install.sh --version 0.3.0 --build-from /src --dry-run 2>/tmp/err; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("left a note more than a day old");
    expect(r.err).toContain("would: keep the image now running as nomad-server:previous");
    expect(r.err).not.toContain("would: leave nomad-server:previous as it is");
  });

  it("but when the server came up healthy after all, the note is stale and the re-run is an ordinary upgrade", () => {
    const r = realRun(`echo "starting running 0" > /tmp/new-server
${untilSwitched}
kill -9 $pid; wait $pid; : > /tmp/docker.log
echo "healthy running 0" > /tmp/new-server
${installer}; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.err).not.toContain("did not finish");
    expect(r.docker).toContain("tag sha256:id-of-nomad-server:0.3.0 nomad-server:previous");
    expect(r.json).toMatchObject({ ok: true, upgraded: true, fromVersion: "0.3.0", backup: `/var/lib/nomad/backups/${r.dumps[1]}` });
    expect(r.files).not.toContain(".upgrading");
  });
});

// The updater: what lets the dashboard ask this host for an upgrade. There is no systemd in the container, so the installer is shown a host that
// has one as far as it looks (the folder systemd keeps while it runs, and a systemctl that records what it is asked), and the runner is called
// directly, the way its service would. The stand-in answers is-enabled with "no" once /tmp/updater-off exists, and refuses to enable once
// /tmp/enable-fails does.
const systemd = `mkdir -p /run/systemd/system /etc/systemd/system
cat > /usr/local/bin/systemctl <<'STUB'
#!/bin/sh
echo "$*" >> /tmp/systemctl.log
case "$1" in is-enabled) [ ! -f /tmp/updater-off ] ;; enable) [ ! -f /tmp/enable-fails ] ;; esac
STUB
chmod +x /usr/local/bin/systemctl
`;
const dir = "/var/lib/nomad/data/update";
const installUpdater = "(CAMP_INSTALL_SOURCE_ONLY=1; . /install/install.sh; NAME=nomad; DATA_DIR=/var/lib/nomad; install_updater)";
// The updater as an install leaves it, and the installed compose.yml (a published version brings its own, and the upgrade compares the two).
// The kept installer is a stand-in that notes what it was run with and what the update folder held at that moment, then runs the real one.
const withUpdater = `${systemd}${installUpdater} 2>/dev/null
cp /install/compose.yml /opt/nomad/compose.yml
cat > /opt/nomad/install.sh <<'KEPT'
#!/bin/sh
echo "args: $*" >> /tmp/notes
echo "at start: $(ls ${dir} | tr '\\n' ' ')" >> /tmp/notes
echo "status at start: $(tr '\\n' ' ' < ${dir}/status)" >> /tmp/notes
exec sh /install/install.sh "$@"
KEPT
`;
const request = (id: string, version: string, end = "\\n") => `printf 'id=%s\\nversion=%s\\nrequested_at=2026-01-02T03:04:05.678Z${end}' '${id}' '${version}' > ${dir}/request\n`;
// As systemd starts it: nothing to read, no terminal, and SIGPIPE ignored (systemd's default for a service).
const runUpdater = "(trap '' PIPE; exec sh /opt/nomad/updater.sh) </dev/null >/tmp/out 2>/tmp/err; code=$?\n";
// The same in its own process group, as a service has its own control group, until the new server container has been started and the installer waits for its health.
const untilItWaits = `setsid sh /opt/nomad/updater.sh </dev/null >/tmp/out 2>/tmp/err &
pid=$!
n=0; until grep -q 'up -d --no-deps server' /tmp/docker.log 2>/dev/null || [ $n -gt 150 ]; do sleep 0.2; n=$((n + 1)); done; sleep 1`;
const time = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ";

describe("the updater: the dashboard's way to ask this host for an upgrade", () => {
  it("is installed by an upgrade on a host with systemd: the runner, the path unit and its service, and the file that tells the server", () => {
    const r = realRun(`${systemd}sh /install/install.sh --version 0.3.0 --build-from /src --dry-run 2>&1 | grep 'would: install the updater' > /tmp/notes
${installer}; code=$?`);
    expect(r.code, r.err).toBe(0);
    expect(r.notes[0]).toContain("/opt/nomad/updater.sh and the systemd units nomad-updater.path (it watches for /var/lib/nomad/data/update/request) and nomad-updater.service");
    expect(r.files).toContain("updater.sh");
    expect(r.units).toContain("PathExists=/var/lib/nomad/data/update/request\nPathExists=/var/lib/nomad/updater/request.taken\n"); // a new request, and a run that never finished (kept in the runner own folder)
    expect(r.units).toContain("ExecStart=/opt/nomad/updater.sh");
    expect(r.systemctl).toEqual(["daemon-reload", "enable --now nomad-updater.path"]);
    expect(r.update).toEqual({ updater: "format=1" });
    expect(r.err).toContain("updates from the dashboard are on");
  });

  it("stays off when a person turned it off, and does not tell the server it is there when systemd will not enable it", () => {
    const r = realRun(`${systemd}mkdir -p ${dir}; echo format=1 > ${dir}/updater; touch /etc/systemd/system/nomad-updater.path /tmp/updater-off
${installer}; code=$?
ls ${dir} | sed 's/^/off: /' >> /tmp/notes
rm /tmp/updater-off; touch /tmp/enable-fails
${installUpdater} 2>>/tmp/err; echo "refused: $? $(ls ${dir})" >> /tmp/notes`);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("updates from the dashboard are turned off on this server");
    expect(r.err).toContain("could not enable nomad-updater.path");
    expect(r.notes, "no file for the server either time, and neither is a failure").toEqual(["refused: 0"]);
    expect(r.units, "the files are still kept current").toContain("PathExists=");
    expect(r.systemctl).toEqual(["is-enabled --quiet nomad-updater.path", "daemon-reload", "is-enabled --quiet nomad-updater.path", "daemon-reload", "enable --now nomad-updater.path"]);
  });

  it("upgrades to the version a request names, with nothing else on the command line, and says how it went", () => {
    const r = realRun(`${withUpdater}${request("req_1-a", "0.3.0")}${runUpdater}stat -c '%a %n' ${dir} ${dir}/status ${dir}/log >> /tmp/notes`);
    expect(r.code, r.err + r.update.log).toBe(0);
    // The request was gone, and the status said "running", before the installer started.
    expect(r.notes).toEqual([
      "args: --json --version 0.3.0",
      "at start: log status updater ", // request.taken and result are the runner's own, in /var/lib/nomad/updater, and gone when it ends
      expect.stringMatching(new RegExp(`^status at start: id=req_1-a version=0\\.3\\.0 state=running started_at=${time} $`)),
      `700 ${dir}`, `600 ${dir}/status`, `600 ${dir}/log`,
    ]);
    expect(Object.keys(r.update).sort()).toEqual(["log", "status", "updater"]);
    expect(r.update.status).toMatch(new RegExp(`^id=req_1-a\nversion=0\\.3\\.0\nstate=succeeded\nstarted_at=${time}\nfinished_at=${time}\nexit_code=0\nmessage=The server is now version 0\\.3\\.0\\.$`));
    expect(r.update.log).toContain("Replacing the server with 0.3.0");
    expect(r.update.log).toContain('"upgraded":true');
    expect(r.docker).toContain("pull ghcr.io/onenomad-llc/basecamp-server:0.3.0");
    expect(r.docker.filter((l) => l.startsWith("build "))).toEqual([]);
    expect(r.env).toContain("CAMP_IMAGE=ghcr.io/onenomad-llc/basecamp-server:0.3.0");
    // The upgrade it ran installed the updater again, over the script that was running it.
    expect(r.systemctl.filter((l) => l.startsWith("enable"))).toEqual(["enable --now nomad-updater.path", "enable --now nomad-updater.path"]);
  });

  it("never writes through a link the server planted in the update folder: the name is replaced, the target is untouched", () => {
    const r = realRun(`${withUpdater}echo keep > /tmp/target
for n in log status status.new result; do ln -s /tmp/target ${dir}/$n; done
${request("req6", "0.3.0")}${runUpdater}echo "target: $(cat /tmp/target)" >> /tmp/notes
for n in log status; do [ -L ${dir}/$n ] && echo "$n is a link" >> /tmp/notes; done`);
    expect(r.code, r.err).toBe(0);
    expect(r.notes.at(-1)).toBe("target: keep");
    expect(r.update.status).toContain("state=succeeded");
    expect(r.update.log).toContain('"upgraded":true');
  });

  it("ends failed, with the installer's exit code and its message, when the new server does not start and the old version is put back", () => {
    const r = realRun(`${withUpdater}echo "unhealthy exited 0" > /tmp/new-server
${request("req2", "0.3.0")}${runUpdater}`);
    expect(r.code, r.err + r.update.log).toBe(34);
    expect(r.update.status).toMatch(new RegExp(`^id=req2\nversion=0\\.3\\.0\nstate=failed\nstarted_at=${time}\nfinished_at=${time}\nexit_code=34\ncode=upgrade_rolled_back\nmessage=The upgrade to version 0\\.3\\.0 failed \\(it did not become healthy\\), so the old version 0\\.2\\.0 is running again with its database as it was just before the switch\\.$`));
    expect(r.env).toContain("CAMP_IMAGE=nomad-server:0.2.0");
    expect(Object.keys(r.update).sort()).toEqual(["log", "status", "updater"]);
  });

  it("puts the old version back and still says how it ended when it is stopped half way, as systemctl stop would (TERM to everything it runs)", () => {
    const r = realRun(`${withUpdater}echo "starting running 0" > /tmp/new-server
${request("req3", "0.3.0")}${untilItWaits}
kill -TERM -$pid; wait $pid; code=$?`);
    expect(r.code, r.err + r.update.log).toBe(34);
    expect(r.update.log).toContain("The upgrade stopped half way (status 143)");
    expect(r.update.status).toMatch(/\nstate=failed\n[^]*\nexit_code=34\ncode=upgrade_rolled_back\nmessage=The upgrade to version 0\.3\.0 failed \(it was interrupted or stopped unexpectedly, status 143\), so the old version 0\.2\.0 is running again/);
    expect(r.env).toContain("CAMP_IMAGE=nomad-server:0.2.0");
    expect(r.files, "the lock is released").not.toContain("nomad.lock");
  });

  it("marks a run that was killed outright as failed the next time it starts, so the dashboard is not left waiting on it for good", () => {
    const r = realRun(`${withUpdater}echo "starting running 0" > /tmp/new-server
${request("req5", "0.3.0")}${untilItWaits}
kill -KILL -$pid; wait $pid
echo "left: $(ls ${dir} | tr '\\n' ' ')$(grep '^state=' ${dir}/status)" >> /tmp/notes
${runUpdater}`);
    // What the path unit watches for is still there, with a status nothing else would correct; the start it causes puts both right.
    expect(r.notes.at(-1)).toBe("left: log status updater state=running");
    expect(r.code, r.err).toBe(0);
    expect(r.update.status).toMatch(new RegExp(`^id=req5\nversion=0\\.3\\.0\nstate=failed\nstarted_at=${time}\nfinished_at=${time}\nexit_code=1\ncode=interrupted\nmessage=The update to version 0\\.3\\.0 was interrupted before it finished: the updater was killed, or the server restarted\\.`));
    expect(Object.keys(r.update).sort()).toEqual(["log", "status", "updater"]);
    expect(r.notes.filter((l) => l.startsWith("args:")), "the installer ran once: nothing is run again").toHaveLength(1);
  });

  it("leaves a version older than the running one to the installer's own refusal: failed, exit 33, nothing replaced", () => {
    const r = realRun(`${withUpdater}${request("req4", "0.1.0", "")}${runUpdater}`); // no newline after the last line: still three lines
    expect(r.code, r.err + r.update.log).toBe(33);
    expect(r.notes[0]).toBe("args: --json --version 0.1.0");
    expect(r.update.status).toMatch(/\nstate=failed\n[^]*\nexit_code=33\ncode=downgrade\nmessage=Version 0\.1\.0 is older than the running 0\.2\.0\. A newer version's database changes cannot be undone by an older server\.$/);
    expect(r.docker.filter((l) => /^(pull|tag|compose|rm) /.test(l)), "nothing was pulled or replaced").toEqual([]);
  });

  it("takes the code and the message from the installer's JSON, and has its own words when the installer said nothing", () => {
    const fake = (body: string) => `cat > /opt/nomad/install.sh <<'KEPT'\n#!/bin/sh\n${body}\nKEPT\n`;
    const note = (name: string) => `printf '%s\\n' "${name}: $code $(tr '\\n' '|' < ${dir}/status)" >> /tmp/notes\n`; // not echo: dash's would read the \\b
    const r = realRun(withUpdater +
      fake(String.raw`echo progress >&2; printf '%s\n' '{"ok":false,"error":{"code":"usage","message":"The value \"a\\b\" is not one.","hint":"Use \"c\"."}}'; exit 2`) + request("q1", "0.3.0") + runUpdater + note("quoted") +
      fake("kill -9 $$") + request("q2", "0.3.0") + runUpdater + note("killed") +
      fake("exit 34") + request("q3", "0.3.0") + runUpdater + note("silent"));
    const ended = (id: string, rest: string) => new RegExp(`id=${id}\\|version=0\\.3\\.0\\|state=failed\\|started_at=${time}\\|finished_at=${time}\\|${rest}\\|$`);
    expect(r.notes[0]).toMatch(ended("q1", String.raw`exit_code=2\|code=usage\|message=The value "a\\b" is not one\.`));
    expect(r.notes[0]).toMatch(/^quoted: 2 /);
    expect(r.notes[1]).toMatch(ended("q2", String.raw`exit_code=137\|message=The update to version 0\.3\.0 stopped without saying why \(exit code 137\)\. The log has what it did\.`));
    expect(r.notes[2]).toMatch(ended("q3", String.raw`exit_code=34\|message=The update to version 0\.3\.0 failed, and the old version is running again\.`));
    expect(r.update.log, "the log is the last run's alone").not.toContain("progress");
  });

  it("refuses a request that is not exactly an id, a version and a time: removes it, runs nothing, and takes every value as text", () => {
    const at = "requested_at=2026-01-02T03:04:05.678Z";
    // With an id that can be used, the status says the request was refused.
    const withId: [string, string][] = [
      ["a version that is not one", `id=r1\nversion=latest\n${at}`],
      ["an extra key", `id=r1\nversion=0.3.0\n${at}\nforce=1`],
      ["a flag after the version", `id=r1\nversion=0.3.0 --force\n${at}`],
      ["a flag for a version", `id=r1\nversion=--force\n${at}`],
      ["a command after the version", `id=r1\nversion=0.3.0; touch /tmp/pwned\n${at}`],
      ["a command for a version", "id=r1\nversion=$(touch /tmp/pwned)\n" + at],
      ["a command for a time", "id=r1\nversion=0.3.0\nrequested_at=`touch /tmp/pwned`"],
      ["a missing key", "id=r1\nversion=0.3.0"],
      ["a key twice", "id=r1\nversion=0.3.0\nversion=0.4.0"],
    ];
    // Without one there is nothing to tie a status to, so none is written.
    const noId: [string, string][] = [
      ["an id that is a path", `id=../x\nversion=0.3.0\n${at}`],
      ["an id that is a command", "id=$(touch /tmp/pwned)\nversion=0.3.0\n" + at],
      ["an id of 65 characters", `id=${"a".repeat(65)}\nversion=0.3.0\n${at}`],
      ["Windows line ends", `id=r1\r\nversion=0.3.0\r\n${at}\r`],
      ["more than a request holds", `id=r1\nversion=0.3.0\n${at}\n${"x".repeat(600)}`],
      ["nothing", ""],
    ];
    const all = [...withId, ...noId];
    const r = realRun(withUpdater + all.map(([, text], i) => `cat > ${dir}/request <<'REQ'\n${text}${text ? "\n" : ""}REQ
(trap '' PIPE; exec sh /opt/nomad/updater.sh) </dev/null >/dev/null 2>>/tmp/err
echo "${i}|$?|$(ls ${dir} | tr '\\n' ' ')|$(cat ${dir}/status 2>/dev/null | tr '\\n' ' ')" >> /tmp/notes; rm -f ${dir}/status
`).join("") + "ls /tmp/pwned >> /tmp/notes 2>&1; code=0");
    all.forEach(([name], i) => {
      const [, code, left, status] = (r.notes.find((l) => l.startsWith(`${i}|`)) ?? "").split("|");
      expect(code, name).toBe("2");
      if (i < withId.length) {
        expect(left, name).toBe("status updater ");
        expect(status, name).toMatch(new RegExp(`^id=r1 version=(0\\.[34]\\.0)? state=failed started_at=${time} finished_at=${time} exit_code=2 code=bad_request message=The update request was not valid, so nothing was run\\.`));
      } else {
        expect(left, name).toBe("updater ");
        expect(status, name).toBe("");
      }
    });
    expect(r.notes.filter((l) => l.startsWith("args:")), "the installer never ran").toEqual([]);
    expect(r.notes.at(-1), "nothing in a request was run").toContain("No such file");
    expect(r.docker.join(""), "and Docker was never asked anything").toBe("");
  });
});
