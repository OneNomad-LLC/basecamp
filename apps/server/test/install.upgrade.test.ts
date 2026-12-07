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
  inspect) echo true ;;
  exec) echo '{"status":"ok","version":"0.2.0","checks":{}}' ;;
esac
STUB
chmod +x /usr/local/bin/docker
cat > /usr/local/bin/curl <<'STUB'
#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done
echo "$url" >> /tmp/curl.log
[ -z "$CURL_FAIL" ] || exit 22
case "$url" in
  */SHA256SUMS)
    (cd /install && sha256sum compose.yml camp-admin install.sh) > "$out"
    [ "$CURL_SUMS" != wrong ] || sed -i 's/^[0-9a-f]\\{64\\}/0000000000000000000000000000000000000000000000000000000000000000/' "$out"
    [ "$CURL_SUMS" != incomplete ] || sed -i '/camp-admin/d' "$out" ;;
  *) cp "/install/$(basename "$url")" "$out" ;;
esac
STUB
chmod +x /usr/local/bin/curl
set +e
`;
// `env`: variables for the curl stub (CURL_FAIL, CURL_SUMS: wrong or incomplete).
const upgrade = (args: string, env = "") => sh(`${installed} ${env} sh /install/install.sh --json ${args}`);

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

  it("with --force, a dry run plans the downgrade: backup, build, previous tag, only the server, rollback", () => {
    const r = upgrade("--version 0.1.0 --build-from /src --force --dry-run");
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ ok: true, dryRun: true, upgrade: { from: "0.2.0", to: "0.1.0", mode: "build", image: "nomad-server:0.1.0" } });
    const plan = (r.json.plan as string[]).join("\n");
    expect(plan).toContain("save the platform database first");
    expect(plan).toContain("build the server image nomad-server:0.1.0");
    expect(plan).toContain("nomad-server:previous");
    expect(plan).toContain("recreate the server container");
    expect(plan).toContain("pull every image the new compose.yml names");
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
    expect(pulled.json).toMatchObject({ upgrade: { to: "0.3.0", mode: "pull", image: "ghcr.io/onenomad/basecamp-server:0.3.0" } });
    expect(pulled.err).toContain("checked them against https://github.com/onenomad/basecamp/releases/download/v0.3.0/SHA256SUMS");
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
