import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// install.sh --dry-run inside plain Linux containers: nothing is installed or started, so this is quick.
// Needs Docker. The real install is in install.e2e.test.ts (opt in with CAMP_SLOW_TESTS=1).

const installDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../install");
const node = "node:24.23.0-bookworm-slim"; // Debian 12 with a way to open a port

function parse(out: string): Record<string, unknown> {
  try { return JSON.parse(out.split("\n").at(-1) ?? "") as Record<string, unknown>; } catch { return {}; }
}

interface Result { code: number; out: string; err: string; json: Record<string, unknown> }

function run(image: string, args: string[], opts: { env?: Record<string, string>; user?: string; shell?: string } = {}): Result {
  const dockerArgs = ["run", "--rm", "-v", `${installDir}:/install:ro`];
  if (opts.user) dockerArgs.push("--user", opts.user);
  for (const [k, v] of Object.entries(opts.env ?? {})) dockerArgs.push("-e", `${k}=${v}`);
  dockerArgs.push(image, "sh", "-c", opts.shell ?? `sh /install/install.sh ${args.join(" ")}`);
  const r = spawnSync("docker", dockerArgs, { encoding: "utf8" });
  const out = r.stdout.trim();
  return { code: r.status ?? -1, out, err: r.stderr, json: parse(out) };
}

const common = ["--dry-run", "--json", "--image", `example/${randomBytes(4).toString("hex")}:1`, "--public-url", "http://203.0.113.7"];

beforeAll(() => {
  for (const image of ["ubuntu:24.04", "ubuntu:22.04", "debian:12", "ubuntu:20.04", "alpine:3.20", node]) {
    spawnSync("docker", ["pull", "-q", image], { encoding: "utf8" });
  }
}, 120_000);

describe("install.sh --dry-run", () => {
  for (const [image, codename] of [["ubuntu:24.04", "noble"], ["ubuntu:22.04", "jammy"], ["debian:12", "bookworm"]] as const) {
    it(`passes on ${image} and plans Docker from the ${codename} repository`, () => {
      const r = run(image, common);
      expect(r.code).toBe(0);
      expect(r.json).toMatchObject({ ok: true, dryRun: true, publicUrl: "http://203.0.113.7", setupUrl: null, keyFile: "/var/lib/nomad/secrets/secret.key", dataDir: "/var/lib/nomad" });
      const plan = (r.json.plan as string[]).join("\n");
      expect(plan).toContain(`${codename}, stable`);
      expect(plan).toContain("nomad-apps (Caddy, the server and the storage join it");
      expect(plan).toContain("over the private admin network, which is the only address the server trusts forwarded headers from");
      expect(r.out.split("\n")).toHaveLength(1); // exactly one JSON object on stdout
      expect(r.err).not.toMatch(/[0-9a-f]{40}/); // no generated secret is printed
    });
  }

  it("changes nothing", () => {
    const r = run(node, common, { shell: `sh /install/install.sh ${common.join(" ")} >/dev/null 2>&1; ls /opt/nomad /var/lib/nomad 2>&1 | head -2` });
    expect(r.out).toContain("No such file");
  });

  it("plans the updater where there is systemd, and says the dashboard cannot update the server where there is none", () => {
    const without = run("debian:12", common);
    expect(without.code, without.err).toBe(0);
    expect(without.err).toContain("warning: no systemd here: the dashboard cannot update this server");
    expect((without.json.plan as string[]).join("\n")).not.toContain("updater");
    // A host with systemd, as far as the installer looks: the folder systemd keeps while it runs, and a systemctl.
    const r = run("debian:12", common, { shell: `mkdir -p /run/systemd/system; printf '#!/bin/sh\\n' > /usr/local/bin/systemctl; chmod +x /usr/local/bin/systemctl; sh /install/install.sh ${common.join(" ")}; code=$?; ls /opt/nomad /etc/systemd/system/nomad-updater.path >&2; exit $code` });
    expect(r.code, r.err).toBe(0);
    expect((r.json.plan as string[]).join("\n")).toContain("install the updater, which runs this installer's upgrade when the dashboard asks for one: /opt/nomad/updater.sh and the systemd units nomad-updater.path (it watches for /var/lib/nomad/data/update/request) and nomad-updater.service");
    expect(r.err).not.toContain("no systemd here");
    expect(r.err.match(/No such file/g), "and the dry run wrote none of it").toHaveLength(2);
  });

  it("works under busybox sh, not only dash", () => {
    // Alpine is an unsupported OS, so the point is that the script parses and fails with the OS code.
    const r = run("alpine:3.20", common);
    expect(r.code).toBe(11);
  });

  it("exits 10 when not root", () => {
    const r = run("ubuntu:24.04", common, { user: "1000" });
    expect(r.code).toBe(10);
    expect(r.json).toMatchObject({ ok: false, error: { code: "not_root" } });
    expect((r.json.error as { hint: string }).hint).toContain("sudo");
  });

  it("exits 11 on an unsupported OS", () => {
    const r = run("ubuntu:20.04", common);
    expect(r.code).toBe(11);
    expect(r.json).toMatchObject({ ok: false, error: { code: "unsupported_os" } });
  });

  it("exits 12 on an unsupported architecture", () => {
    expect(run("ubuntu:24.04", common, { env: { CAMP_INSTALL_ARCH: "armv7l" } }).code).toBe(12);
  });

  it("exits 13 with the minimum when the server is too small", () => {
    const r = run("ubuntu:24.04", common, { env: { CAMP_INSTALL_MEM_MB: "1024" } });
    expect(r.code).toBe(13);
    expect(r.json).toMatchObject({ error: { code: "too_little_memory" } });
    expect((r.json.error as { message: string }).message).toContain("4 GB");
    expect(r.err).toContain("Nothing was changed");
  });

  it("takes a 4 GB server, which reports less than 4 GiB, and refuses a 3 GB one", () => {
    expect(run("ubuntu:24.04", common, { env: { CAMP_INSTALL_MEM_MB: "3800" } }).code).toBe(0);
    expect(run("ubuntu:24.04", common, { env: { CAMP_INSTALL_MEM_MB: "2900" } }).code).toBe(13);
  });

  it("exits 14 when there is too little disk", () => {
    expect(run("ubuntu:24.04", common, { env: { CAMP_INSTALL_DISK_MB: "500" } }).code).toBe(14);
  });

  it("exits 15 when port 80 is in use", () => {
    const r = run(node, common, { shell: `node -e 'require("net").createServer().listen(80, () => require("fs").writeFileSync("/tmp/listening", ""))' & i=0; while [ $i -lt 600 ] && ! test -e /tmp/listening; do sleep 0.1; i=$((i+1)); done; sh /install/install.sh ${common.join(" ")}` });
    expect(r.code).toBe(15);
    expect(r.json).toMatchObject({ error: { code: "ports_in_use" } });
  });

  it("exits 18 with no image source, and 2 when both are given", () => {
    const noImage = run("ubuntu:24.04", ["--dry-run", "--json", "--public-url", "http://203.0.113.7"]);
    expect(noImage.code).toBe(18);
    expect((noImage.json.error as { hint: string }).hint).toContain("--build-from");
    expect(run("ubuntu:24.04", ["--json", "--image", "a", "--build-from", "/x"]).code).toBe(2);
  });

  it("reports every failing check in a dry run, with the first as the error", () => {
    const r = run("ubuntu:24.04", common, { env: { CAMP_INSTALL_MEM_MB: "1024", CAMP_INSTALL_DISK_MB: "500" } });
    expect(r.code).toBe(13);
    expect((r.json.otherFailures as { code: string }[]).map((f) => f.code)).toContain("too_little_disk");
  });

  it("exits 2 on an unknown flag, and --help lists every exit code", () => {
    expect(run("ubuntu:24.04", ["--nope"]).code).toBe(2);
    const help = run("ubuntu:24.04", ["--help"]);
    expect(help.code).toBe(0);
    for (const code of [0, 1, 2, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]) expect(help.out).toMatch(new RegExp(`^\\s+${code}  `, "m"));
    for (const flag of ["--dry-run", "--json", "--public-url", "--image", "--build-from", "--data-dir", "--server-ip", "--acme-email"]) expect(help.out).toContain(flag);
    expect(help.out).toContain("CAMP_TLS_ISSUER");
  });

  it("finds a default address without calling out, or says to pass --public-url", () => {
    const r = run("ubuntu:24.04", ["--dry-run", "--json", "--image", "example/x:1"]);
    // In a container the default route is a private bridge address: accepted, with a warning.
    expect([0, 19]).toContain(r.code);
    if (r.code === 0) expect(r.err).toContain("private");
  });
});

describe("install.sh, a dry run in which a check failed", () => {
  const noImage = ["--dry-run", "--json", "--public-url", "http://203.0.113.7"];

  it("prints no plan, names the failed checks, and never shows an empty image name", () => {
    const r = run("ubuntu:24.04", noImage, { env: { CAMP_INSTALL_MEM_MB: "1024" } });
    expect(r.code).toBe(13);
    expect(r.err).not.toContain("would:");
    expect(r.err).not.toMatch(/image\s*$/m); // "reuse the server image " with nothing after it
    expect(r.err).toContain("2 check(s) failed (too_little_memory, no_image)");
    expect(r.err).toContain("Nothing would be done until they pass");
    // The JSON keeps its documented shape: an error and the other failures, and no plan to mislead.
    expect(r.json).toMatchObject({ ok: false, dryRun: true, error: { code: "too_little_memory" } });
    expect((r.json.otherFailures as { code: string }[]).map((f) => f.code)).toEqual(["no_image"]);
    expect(r.json).not.toHaveProperty("plan");
  });

  it("still prints the plan, after the checks, when every check passed", () => {
    const r = run("ubuntu:24.04", common);
    expect(r.code).toBe(0);
    expect(r.err).toContain("every check passed");
    expect(r.err).toMatch(/would: pull the server image example\/[0-9a-f]+:1\n/);
    expect(r.err.indexOf("would:")).toBeGreaterThan(r.err.indexOf("every check passed"));
  });
});

describe("install.sh, what it says at the end", () => {
  // The script runs main on load, so the function is cut out of the script and run on its own.
  const finishWith = (args: string, jsonFlag = 0) =>
    run("ubuntu:24.04", [], {
      shell: `sed -n '/^json_str()/p;/^json_or_null()/p;/^mode_json()/,/^}/p;/^finish()/,/^}/p' /install/install.sh > /tmp/f.sh; PUBLIC_URL=http://203.0.113.7 MODE=ip APPS_ADDRESS=x SERVER_IP= TLS_ISSUER=acme DNS_CHECK= KEY_FILE=/k/secret.key DATA_DIR=/d NAME=nomad JSON=${jsonFlag}; . /tmp/f.sh; finish ${args}`,
    });

  it("when setup is not complete: the setup link, and the next step is to open it", () => {
    const r = finishWith("http://203.0.113.7/setup#token=abc false 0.1.0 ''");
    expect(r.out).toContain("Setup link: http://203.0.113.7/setup#token=abc");
    expect(r.out).toContain("Next: open the setup link, create the owner account, then log the CLI in.");
  });

  it("when setup is already complete: says so, gives no link, and the next step is a token from the admin command", () => {
    const r = finishWith("'' true 0.1.0 ''");
    expect(r.out).toContain("already complete");
    expect(r.out).not.toContain("Setup link:");
    expect(r.out).not.toContain("open the setup link");
    expect(r.out).toContain("Next: create a token for the CLI or an agent: camp-admin token create --name <name>");
  });

  it("the JSON agrees with the text in both states", () => {
    expect(finishWith("'' true 0.1.0 ''", 1).json).toMatchObject({ ok: true, setupComplete: true, setupUrl: null });
    expect(finishWith("http://203.0.113.7/setup#token=abc false 0.1.0 ''", 1).json).toMatchObject({ ok: true, setupComplete: false, setupUrl: "http://203.0.113.7/setup#token=abc" });
  });
});

describe("install.sh --public-url", () => {
  const withUrl = (url: string, env: Record<string, string> = {}) =>
    run("ubuntu:24.04", ["--dry-run", "--json", "--image", "example/x:1", "--public-url", url], { env });

  it("accepts http:// and an IPv4 address, with or without a trailing slash", () => {
    expect(withUrl("http://203.0.113.7").code).toBe(0);
    expect(withUrl("http://203.0.113.7/").json).toMatchObject({ publicUrl: "http://203.0.113.7" });
  });

  for (const [what, url, why] of [
    ["a domain name over plain http", "http://deploy.example.com", "domain name over plain http"],
    ["an address with a port", "http://203.0.113.7:8080", "has a port"],
    ["an IPv6 address", "http://[2001:db8::1]", "IPv6"],
    ["an IPv6 address with a port", "http://[2001:db8::1]:8080", "IPv6"],
    ["four numbers that are not an address", "http://999.1.1.1", "not an IPv4 address"],
  ] as const) {
    it(`refuses ${what} with exit 2 and says what is supported`, () => {
      const r = withUrl(`'${url}'`);
      expect(r.code).toBe(2);
      expect(r.json).toMatchObject({ ok: false, error: { code: "usage" } });
      expect((r.json.error as { message: string }).message).toContain(why);
      const hint = (r.json.error as { hint: string }).hint;
      expect(hint).toContain("--public-url http://203.0.113.7");
      expect(hint).toContain("come in a later version");
    });
  }

  it("does not touch the test overrides: the published ports come from CAMP_INSTALL_*, not from the address", () => {
    const r = withUrl("http://203.0.113.7", { CAMP_INSTALL_HTTP_PORT: "28080", CAMP_INSTALL_HTTPS_PORT: "28443" });
    expect(r.code).toBe(0);
    expect((r.json.plan as string[]).join("\n")).toContain("ports 28080 and 28443");
    expect(r.json).toMatchObject({ publicUrl: "http://203.0.113.7" });
  });
});

describe("install.sh, settings it saves in the env file", () => {
  // A previous install, as the script wrote it: only the env file is needed for a dry run.
  const saved = "CAMP_NAME=nomad\\nCAMP_IMAGE=example/x:1\\nCAMP_POSTGRES_PASSWORD=pw\\nCAMP_PUBLIC_BASE_URL=http://203.0.113.7\\nCAMP_DATA_DIR=/var/lib/nomad\\nCAMP_HTTP_PORT=8080\\nCAMP_HTTPS_PORT=8443\\nCAMP_ADMIN_NET=10.9.9\\n";
  // `started`: the earlier run got as far as the server answering (the installer leaves .started then). Before that, its settings may still be changed.
  const rerun = (env: Record<string, string> = {}, started = true) =>
    run("ubuntu:24.04", [], { env, shell: `mkdir -p /opt/nomad && printf '${saved}' > /opt/nomad/.env${started ? " && touch /opt/nomad/.started" : ""} && sh /install/install.sh --dry-run --json` });

  it("lets a retry change the range when the earlier run never started the server (D5)", () => {
    const r = rerun({ CAMP_INSTALL_ADMIN_NET: "10.8.8" }, false);
    expect(r.code).toBe(0);
    expect((r.json.plan as string[]).join("\n")).toContain("the private admin network 10.8.8.0/29");
    expect(r.err).toContain("never started the server, so 10.8.8 replaces it");
  });

  it("keeps the saved range, ports and name when nothing is given", () => {
    const r = rerun();
    expect(r.code).toBe(0);
    const plan = (r.json.plan as string[]).join("\n");
    expect(plan).toContain("the private admin network 10.9.9.0/29");
    expect(plan).toContain("ports 8080 and 8443");
    expect(plan).toContain("the name nomad");
  });

  it("reads an env file written before the rename, whose keys start with ND_", () => {
    const old = saved.replaceAll("CAMP_", "ND_");
    const r = run("ubuntu:24.04", [], { shell: `mkdir -p /opt/nomad && printf '${old}' > /opt/nomad/.env && touch /opt/nomad/.started && sh /install/install.sh --dry-run --json` });
    expect(r.code).toBe(0);
    const plan = (r.json.plan as string[]).join("\n");
    expect(plan).toContain("the private admin network 10.9.9.0/29");
    expect(plan).toContain("ports 8080 and 8443");
    expect(plan).toContain("keep the existing database password"); // read from ND_POSTGRES_PASSWORD, not made anew
  });

  it("accepts the same value again", () => {
    expect(rerun({ CAMP_INSTALL_ADMIN_NET: "10.9.9", CAMP_INSTALL_HTTP_PORT: "8080" }).code).toBe(0);
  });

  for (const [variable, value, label] of [
    ["CAMP_INSTALL_ADMIN_NET", "10.8.8", "the private admin network range 10.9.9, not 10.8.8"],
    ["CAMP_INSTALL_HTTP_PORT", "9090", "HTTP port 8080, not 9090"],
    ["CAMP_INSTALL_HTTPS_PORT", "9443", "HTTPS port 8443, not 9443"],
    ["CAMP_INSTALL_NAME", "other", "the name prefix nomad, not other"],
  ] as const) {
    it(`refuses a different ${variable} with exit 2 and says how to change it`, () => {
      const r = rerun({ [variable]: value });
      expect(r.code).toBe(2);
      expect(r.json).toMatchObject({ ok: false, error: { code: "usage" } });
      expect((r.json.error as { message: string }).message).toContain(label);
      const hint = (r.json.error as { hint: string }).hint;
      expect(hint).toContain(`without setting ${variable}`);
      expect(hint).toContain("docker compose -p nomad");
      expect(hint).toContain("down");
    });
  }
});

/** The compose file as Docker reads it, with the values the installer's env file would give. */
function composeConfig(base: NodeJS.ProcessEnv = process.env): { services: Record<string, Record<string, unknown>> } {
  const env = { ...base, CAMP_NAME: "nomad", CAMP_IMAGE: "example/x:1", CAMP_POSTGRES_PASSWORD: "pw", CAMP_PUBLIC_BASE_URL: "http://203.0.113.7", CAMP_DATA_DIR: "/var/lib/nomad", CAMP_ADMIN_NET: "10.255.77" };
  const r = spawnSync("docker", ["compose", "-f", join(installDir, "compose.yml"), "config", "--format", "json"], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`docker compose config failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as { services: Record<string, Record<string, unknown>> };
}

describe("install/compose.yml", () => {
  it("mounts the updater's folder on its own, so the server's root cannot replace it with a link", () => {
    const vols = composeConfig().services.server!.volumes as { source: string; target: string }[];
    expect(vols.find((v) => v.target === "/var/lib/nomad/update")?.source).toBe("/var/lib/nomad/data/update");
  });

  it("rotates the log of all three platform containers (D7)", () => {
    const { services } = composeConfig();
    for (const name of ["postgres", "server", "caddy"]) {
      expect(services[name]!.logging, name).toEqual({ driver: "json-file", options: { "max-size": "10m", "max-file": "3" } });
    }
  });

  it("passes CAMP_PRUNE_IMAGE_LAYERS to the server, true unless the env file says otherwise (B19)", () => {
    const prune = (value: string | undefined) =>
      (composeConfig({ ...process.env, CAMP_PRUNE_IMAGE_LAYERS: value }).services.server!.environment as Record<string, string>).CAMP_PRUNE_IMAGE_LAYERS;
    expect(prune(undefined)).toBe("true"); // spawnSync leaves out an undefined variable
    expect(prune("false")).toBe("false");
  });

  it("passes CAMP_HOST_LEVEL to the server, 1 when an older installer's env file has none", () => {
    const level = (value: string | undefined) => (composeConfig({ ...process.env, CAMP_HOST_LEVEL: value }).services.server!.environment as Record<string, string>).CAMP_HOST_LEVEL;
    expect(level(undefined)).toBe("1");
    expect(level("2")).toBe("2");
  });
});

describe("install.sh, pulling the platform images (D14)", () => {
  // A stand-in docker that passes every check, lists the compose file's images, has none of them, and cannot pull postgres.
  const fake = `mkdir -p /fake /tmp/t && cat > /fake/docker <<'EOF'
#!/bin/sh
case "$1" in
  version) echo 29.0.0 ;;
  compose) case "$*" in *"config --images"*) printf 'postgres:17.6-alpine\\ncaddy:2.11.2-alpine\\nexample/x:1\\n' ;; esac ;;
  pull) case "$2" in postgres*) echo "Error response from daemon: unauthorized" >&2; exit 1 ;; esac ;;
  volume|image|inspect) exit 1 ;;
  network) [ "$2" != inspect ] || exit 1 ;;
esac
exit 0
EOF
chmod +x /fake/docker && export PATH=/fake:$PATH`;

  it("reports a registry failure as such, with its own exit code, and never as a container problem", () => {
    const r = run("ubuntu:24.04", [], { env: { CAMP_INSTALL_DIR: "/tmp/t/opt", CAMP_INSTALL_BUILDER_HOST_RULES: "skip" }, shell: `${fake}\nsh /install/install.sh --json --image example/x:1 --public-url http://203.0.113.7 --data-dir /tmp/t/data` });
    expect(r.code).toBe(30);
    expect(r.json).toMatchObject({ ok: false, error: { code: "platform_pull" } });
    expect((r.json.error as { message: string }).message).toContain("postgres:17.6-alpine");
    expect(r.err).not.toContain("Could not start Postgres");
  });

  it("checks the database over TCP, not the socket", () => {
    const { services } = composeConfig();
    expect((services.postgres!.healthcheck as { test: string[] }).test.join(" ")).toContain("pg_isready -h 127.0.0.1");
  });
});

describe("install.sh, updates (D12)", () => {
  // A stand-in docker whose Postgres container runs the given image.
  const withPostgres = (image: string) =>
    `mkdir /fake && printf '#!/bin/sh\\ncase "$1" in version) echo 29.0.0;; inspect) case "$*" in *Config.Image*) echo ${image};; *) exit 1;; esac;; volume|network|image) exit 1;; *) exit 0;; esac\\n' > /fake/docker && chmod +x /fake/docker && PATH=/fake:$PATH`;

  it("refuses a change of Postgres's major version, with what to do, and changes nothing", () => {
    const r = run("ubuntu:24.04", [], { shell: `${withPostgres("postgres:16.3-alpine")} sh /install/install.sh --dry-run ${common.join(" ")}` });
    expect(r.code).toBe(28);
    expect(r.json).toMatchObject({ ok: false, error: { code: "postgres_major" } });
    const { message, hint } = r.json.error as { message: string; hint: string };
    expect(message).toContain("from version 16 to 17");
    expect(hint).toContain("pg_dump");
    expect(hint).toContain("Nothing was changed");
  });

  it("lets a minor change through", () => {
    const r = run("ubuntu:24.04", [], { shell: `${withPostgres("postgres:17.2-alpine")} sh /install/install.sh --dry-run ${common.join(" ")}` });
    expect(r.code).toBe(0);
    expect(r.err).toContain("Postgres stays on version 17");
  });
});

describe("install.sh, a Docker that cannot work (D6)", () => {
  // A stand-in docker that answers the version and compose checks; `compose` is what `docker compose version` calls.
  const fakeDocker = (dir: string, composeWorks: boolean) =>
    `mkdir -p ${dir} && printf '#!/bin/sh\\ncase "$1" in version) echo 29.0.0;; compose) exit ${composeWorks ? 0 : 1};; volume|network|image) exit 1;; *) exit 0;; esac\\n' > ${dir}/docker && chmod +x ${dir}/docker`;

  it("refuses Docker from snap with its own code and a way out", () => {
    const r = run("ubuntu:24.04", [], { shell: `${fakeDocker("/snap/bin", true)} && PATH=/snap/bin:$PATH sh /install/install.sh --dry-run ${common.join(" ")}` });
    expect(r.code).toBe(27);
    expect(r.json).toMatchObject({ ok: false, error: { code: "docker_snap" } });
    expect((r.json.error as { hint: string }).hint).toContain("snap remove docker");
  });

  it("names the package that exists when the compose plugin is missing", () => {
    const r = run("ubuntu:24.04", [], { shell: `${fakeDocker("/fake", false)} && PATH=/fake:$PATH sh /install/install.sh --dry-run ${common.join(" ")}` });
    expect(r.code).toBe(17);
    expect(r.json).toMatchObject({ error: { code: "compose_missing" } });
    const hint = (r.json.error as { hint: string }).hint;
    expect(hint).toContain("docker-compose-plugin");
    expect(hint).toContain("Docker's own repository");
  });
});

describe("install.sh, one run at a time (D4)", () => {
  const real = ["--json", "--image", "example/x:1", "--public-url", "http://203.0.113.7"];
  const env = { CAMP_INSTALL_DIR: "/tmp/t/opt" };
  const lock = "/tmp/t/opt.lock";

  it("a second real run while one is going exits 26 and leaves the first one's lock alone", () => {
    const r = run("ubuntu:24.04", [], { env, shell: `mkdir -p ${lock} && echo 1 > ${lock}/pid && sh /install/install.sh ${real.join(" ")}; echo "after:$(cat ${lock}/pid)" >&2` });
    expect(r.code).toBe(0); // the shell's own status: the echo
    expect(r.json).toMatchObject({ ok: false, error: { code: "install_running" } });
    expect(r.err).toContain("Another run of this installer is already going (process 1)");
    expect(r.err).toContain("after:1");
  });

  it("exits 26 on the installer's own status", () => {
    const r = run("ubuntu:24.04", [], { env, shell: `mkdir -p ${lock} && echo 1 > ${lock}/pid && exec sh /install/install.sh ${real.join(" ")}` });
    expect(r.code).toBe(26);
  });

  it("a dry run does not take the lock, reports anyway, and says that a real run is going", () => {
    const r = run("ubuntu:24.04", [], { env, shell: `mkdir -p ${lock} && echo 1 > ${lock}/pid && sh /install/install.sh --dry-run ${real.join(" ")}; test -d ${lock} && echo lock-left >&2` });
    expect(r.json).toMatchObject({ ok: true, dryRun: true });
    expect(r.err).toContain("another run of this installer is going (process 1)");
    expect(r.err).toContain("lock-left");
  });

  it("replaces a stale lock, and releases its own on a failing exit", () => {
    const r = run("ubuntu:24.04", [], { env: { ...env, CAMP_INSTALL_ARCH: "armv7l" }, shell: `mkdir -p ${lock} && echo 999999 > ${lock}/pid && sh /install/install.sh ${real.join(" ")}; test -e ${lock} && echo lock-left >&2 || echo lock-gone >&2` });
    expect(r.json).toMatchObject({ ok: false, error: { code: "unsupported_arch" } });
    expect(r.err).toContain("lock-gone");
  });

  it("releases the lock when it is stopped from outside", () => {
    // Held up in apt: a TERM must still clean up. The shell acts on TERM once the command it is running returns, so the apt-get here is a stand-in that
    // takes 3 seconds: with the real one the test waited on Ubuntu's package servers, and timed out on a day they were slow.
    const slowApt = "mkdir /fake && printf '#!/bin/sh\\nsleep 3\\n' > /fake/apt-get && chmod +x /fake/apt-get;";
    const r = run("ubuntu:24.04", [], { env, shell: `${slowApt} PATH=/fake:$PATH sh /install/install.sh ${real.join(" ")} >/dev/null 2>&1 & p=$!; i=0; while [ $i -lt 600 ] && ! test -d ${lock}; do sleep 0.1; i=$((i+1)); done; test -d ${lock} && echo lock-held >&2; kill -TERM $p; wait $p; echo "status:$?" >&2; test -e ${lock} && echo lock-left >&2 || echo lock-gone >&2` });
    expect(r.err).toContain("lock-held");
    expect(r.err).toContain("status:1"); // "unexpected failure", the documented 1
    expect(r.err).toContain("lock-gone");
  });

  it("says why, in JSON too, when something fails that no check expected", () => {
    // A fake docker that passes every check, and a data directory that cannot be made: `mkdir` fails under set -e.
    const fake = `mkdir /fake && printf '#!/bin/sh\\ncase "$1" in version) echo 29.0.0;; volume|network|image) exit 1;; *) exit 0;; esac\\n' > /fake/docker && chmod +x /fake/docker && PATH=/fake:$PATH`;
    const r = run("ubuntu:24.04", [], { env, shell: `${fake} sh /install/install.sh ${real.join(" ")} --data-dir /etc/hostname/x; echo "status:$?" >&2; test -e ${lock} && echo lock-left >&2 || echo lock-gone >&2` });
    expect(r.json).toMatchObject({ ok: false, error: { code: "unexpected" } });
    expect(r.err).toContain("status:1");
    expect(r.err).toContain("lock-gone");
  });
});

describe("install.sh, values that go into the env file", () => {
  it("refuses a data directory or an image name that the env file could not hold, with exit 2", () => {
    const dir = run("ubuntu:24.04", ["--dry-run", "--json", "--image", "example/x:1", "--public-url", "http://203.0.113.7", "--data-dir", "'/srv/my data'"]);
    expect(dir.code).toBe(2);
    expect(dir.json).toMatchObject({ ok: false, error: { code: "usage" } });
    expect(dir.err).toContain("has a space");
    const image = run("ubuntu:24.04", ["--dry-run", "--json", "--image", "'ex ample:1'", "--public-url", "http://203.0.113.7"]);
    expect(image.code).toBe(2);
    expect((image.json.error as { message: string }).message).toContain("image name");
  });

  it("refuses an CAMP_PRUNE_IMAGE_LAYERS the server would not start with, with exit 2 (B19)", () => {
    const r = run("ubuntu:24.04", common, { env: { CAMP_PRUNE_IMAGE_LAYERS: "off" } });
    expect(r.code).toBe(2);
    expect((r.json.error as { message: string }).message).toContain("CAMP_PRUNE_IMAGE_LAYERS must be true or false");
  });
});

describe("the server image's build files", () => {
  const repo = resolve(installDir, "..");
  const patterns = (file: string) => readFileSync(join(repo, file), "utf8").split("\n").filter((l) => l.trim() && !l.startsWith("#"));

  it("has the same ignore patterns for BuildKit (per-Dockerfile file) and for the classic builder (root file)", () => {
    expect(patterns(".dockerignore")).toEqual(patterns("apps/server/Dockerfile.dockerignore"));
  });

  it("pins the base image by digest as well as by tag, and leaves no package store or npm cache in a layer", () => {
    const dockerfile = readFileSync(join(repo, "apps/server/Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^FROM node:[\d.]+-bookworm-slim@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile).toContain("npm cache clean --force");
    expect(dockerfile).toContain("rm -rf /tmp/pnpm-store");
  });

  it("gives Postgres time to shut down", () => {
    expect(composeConfig().services.postgres!.stop_grace_period).toBe("1m0s");
  });
});

describe("install.sh, rules for the real server that a container cannot show", () => {
  const source = readFileSync(join(installDir, "install.sh"), "utf8");

  it("runs every apt command through the helpers that wait for apt's locks", () => {
    // `apt-get install` waits for the dpkg lock only when told to, and `apt-get update` needs its own retry (checked in an ubuntu:24.04 container).
    expect(source).toMatch(/apt-get -o "DPkg::Lock::Timeout=\$APT_WAIT_SECONDS"/);
    expect(source.split("\n").filter((l) => /^\s*apt-get\s/.test(l))).toEqual([]);
  });

  it("gives every download https only, TLS 1.2 or newer, a connect time-out, a total time-out and retries", () => {
    const curls = source.split("\n").filter((l) => /^\s*(?:[a-z_]+ &&\s*)?curl /.test(l));
    expect(curls.length).toBeGreaterThan(0);
    for (const l of curls) {
      expect(l).toContain("--proto '=https' --tlsv1.2");
      expect(l).toContain("--connect-timeout");
      expect(l).toContain("--max-time");
      expect(l).toContain("--retry");
    }
  });
});

// Task 1.49: domain mode. The DNS check runs here against a stand-in for DNS (CAMP_INSTALL_HOSTS, a file of "<address> <name>" lines),
// and a dry run is enough to see every refusal and what a real run would do.
describe("install.sh in domain mode (--public-url https://<domain>)", () => {
  const D = "deploy.example.com";
  const ok = (extra: string[] = [], env: Record<string, string> = {}, hosts = `203.0.113.7 ${D}\\n203.0.113.7 nd-dns-check.${D}\\n`) =>
    run("ubuntu:24.04", [], {
      env,
      shell: `printf '${hosts}' > /tmp/hosts && CAMP_INSTALL_HOSTS=/tmp/hosts sh /install/install.sh --dry-run --json --image example/x:1 --public-url https://${D} --server-ip 203.0.113.7 ${extra.join(" ")}`,
    });

  it("passes when both records point at the server, and says what a real run would do", () => {
    const r = ok();
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({
      ok: true, dryRun: true, publicUrl: `https://${D}`, mode: "domain", appsAddress: `https://<app>-<project>[-<hash>].${D}`,
      serverIp: "203.0.113.7", tlsIssuer: "acme", dnsCheck: "passed",
    });
    expect(r.err).toContain(`DNS: ${D} and *.${D}`);
    const plan = (r.json.plan as string[]).join("\n");
    expect(plan).toContain(`Caddy serves HTTPS on port 443 and redirects port 80 to it`);
    expect(plan).toContain("from acme");
    expect(plan).toContain("their old addresses stop answering");
    expect(r.out.split("\n")).toHaveLength(1);
  });

  it("keeps IP mode's JSON unchanged apart from the mode's own fields when http is asked for on purpose", () => {
    const r = run("ubuntu:24.04", ["--dry-run", "--json", "--image", "example/x:1", "--public-url", "http://203.0.113.7"]);
    expect(r.json).toMatchObject({ ok: true, publicUrl: "http://203.0.113.7", mode: "ip", tls: "none", appsAddress: "http://<app>-<project>[-<hash>].203-0-113-7.sslip.io", serverIp: null, tlsIssuer: null, dnsCheck: null });
    expect((r.json.plan as string[]).join("\n")).not.toContain("domain mode");
    expect((r.json.plan as string[]).join("\n")).not.toContain("IP mode with HTTPS");
  });

  // Task 2.13: IP mode with HTTPS. The installer cannot reach Let's Encrypt here, so the wait and the fallback are in the slow install test.
  describe("IP mode with HTTPS (task 2.13)", () => {
    const ipTls = { ok: true, publicUrl: "https://203.0.113.7", mode: "ip", tls: "acme-ip", appsAddress: "https://<app>-<project>[-<hash>].203-0-113-7.sslip.io", serverIp: null, tlsIssuer: "acme", dnsCheck: null };
    const dry = (args: string[], env: Record<string, string> = {}, pre = "") =>
      run("ubuntu:24.04", [], { env, shell: `${pre}sh /install/install.sh --dry-run --json --image example/x:1 ${args.join(" ")}` });
    const saved = (url: string, extra = "") => `mkdir -p /opt/nomad && printf 'CAMP_NAME=nomad\\nCAMP_IMAGE=example/x:1\\nCAMP_POSTGRES_PASSWORD=pw\\nCAMP_PUBLIC_BASE_URL=${url}\\nCAMP_DATA_DIR=/var/lib/nomad\\nCAMP_HTTP_PORT=80\\nCAMP_HTTPS_PORT=443\\nCAMP_ADMIN_NET=10.255.77\\n${extra}' > /opt/nomad/.env && touch /opt/nomad/.started && `;

    it("--public-url https://<IPv4> asks for a certificate for the address, and plans the wait and the fallback", () => {
      const r = dry(["--public-url", "https://203.0.113.7"]);
      expect(r.code, r.err).toBe(0);
      expect(r.json).toMatchObject(ipTls);
      const plan = (r.json.plan as string[]).join("\n");
      expect(plan).toContain("short-lived certificate for 203.0.113.7");
      expect(plan).toContain("fall back to http://203.0.113.7");
      expect(plan).not.toContain("domain mode");
    });

    it("a server with no --public-url and nothing saved defaults to it", () => {
      // The default route's address in a container is a private one: it only has to be taken as an address of IP mode with HTTPS.
      const r = dry([]);
      expect(r.json).toMatchObject({ mode: "ip", tls: "acme-ip" });
      expect(String(r.json.publicUrl)).toMatch(/^https:\/\/\d+\.\d+\.\d+\.\d+$/);
    });

    it("an install saved as http://<IPv4> by an earlier version, or by a fall back, is moved to https by a run with no --public-url", () => {
      expect(dry([], {}, saved("http://203.0.113.7")).json).toMatchObject(ipTls);
      expect(dry([], {}, saved("https://203.0.113.7")).json).toMatchObject(ipTls);
    });

    it("http:// given with --public-url is plain http on purpose, kept by later runs, until https:// is given", () => {
      expect(dry(["--public-url", "http://203.0.113.7"]).json).toMatchObject({ publicUrl: "http://203.0.113.7", tls: "none" }); // a fresh install
      expect(dry(["--public-url", "http://203.0.113.7"], {}, saved("https://203.0.113.7", "CAMP_IP_PLAIN=\\n")).json).toMatchObject({ publicUrl: "http://203.0.113.7", tls: "none" });
      expect(dry(["--public-url", "http://203.0.113.7"], {}, saved("https://203.0.113.7")).json).toMatchObject({ publicUrl: "http://203.0.113.7", tls: "none" }); // from a domain install's env, say
      expect(dry([], {}, saved("http://203.0.113.7", "CAMP_IP_PLAIN=1\\n")).json).toMatchObject({ publicUrl: "http://203.0.113.7", tls: "none" });
      expect(dry(["--public-url", "https://203.0.113.7"], {}, saved("http://203.0.113.7", "CAMP_IP_PLAIN=1\\n")).json).toMatchObject(ipTls);
    });

    it("an install an older version made (saved http, no CAMP_IP_PLAIN yet) moves to https even when the run passes the http flag it always passed", () => {
      expect(dry(["--public-url", "http://203.0.113.7"], {}, saved("http://203.0.113.7")).json).toMatchObject(ipTls);
      // ... and once it has moved, the flag is a choice.
      expect(dry(["--public-url", "http://203.0.113.7"], {}, saved("https://203.0.113.7", "CAMP_IP_PLAIN=\\n")).json).toMatchObject({ tls: "none" });
    });

    it("takes the issuer, and still refuses the flags of domain mode", () => {
      expect(dry(["--public-url", "https://203.0.113.7"], { CAMP_TLS_ISSUER: "acme-staging" }).json).toMatchObject({ tlsIssuer: "acme-staging" });
      expect(dry(["--public-url", "https://203.0.113.7", "--server-ip", "203.0.113.7"]).code).toBe(2);
    });

    it("falls back to http without failing: the saved URL and the apps' address become http, the server is recreated and re-routed, and a warning says why", () => {
      const r = run("ubuntu:24.04", [], {
        shell: [
          "sed -n '/^fall_back_to_http()/,/^}/p' /install/install.sh > /tmp/f.sh",
          "printf 'CAMP_NAME=nomad\\nCAMP_PUBLIC_BASE_URL=https://203.0.113.7\\nCAMP_IP_PLAIN=\\n' > /tmp/env",
          "warn() { echo \"warning: $*\" >&2; }; compose() { echo \"compose $*\"; }; wait_healthy() { echo \"healthy $1\"; }; set_control_route() { echo routed; }",
          "ENV_FILE=/tmp/env PUBLIC_HOST=203.0.113.7 PUBLIC_URL=https://203.0.113.7 APPS_ADDRESS='https://<app>.203-0-113-7.sslip.io' IP_CERT_WAIT_SECONDS=60 CADDY=nomad-caddy SERVER=nomad-server IP_TLS=1 IP_FELL_BACK=0",
          ". /tmp/f.sh; fall_back_to_http; echo \"$PUBLIC_URL $APPS_ADDRESS $IP_TLS $IP_FELL_BACK\"; cat /tmp/env",
        ].join("; "),
      });
      expect(r.code, r.err).toBe(0);
      expect(r.out.split("\n")).toEqual(["compose up -d server", "healthy nomad-server", "routed", "http://203.0.113.7 http://<app>.203-0-113-7.sslip.io 0 1", "CAMP_NAME=nomad", "CAMP_PUBLIC_BASE_URL=http://203.0.113.7", "CAMP_IP_PLAIN="]);
      expect(r.err).toContain("warning: no certificate for 203.0.113.7 arrived within 60 seconds, so this server stays on http://203.0.113.7");
    });

    it("says the address, mode and certificate plainly in the output of a finished run", () => {
      const finish = (vars: string) => run("ubuntu:24.04", [], {
        shell: `sed -n '/^json_str()/p;/^json_or_null()/p;/^mode_json()/,/^}/p;/^finish()/,/^}/p' /install/install.sh > /tmp/f.sh; PUBLIC_URL=http://203.0.113.7 MODE=ip APPS_ADDRESS=x SERVER_IP= TLS_ISSUER=acme DNS_CHECK= KEY_FILE=/k/secret.key DATA_DIR=/d NAME=nomad JSON=1 ${vars}; . /tmp/f.sh; finish '' true 0.1.0 ''`,
      });
      expect(finish("IP_TLS=1 IP_FELL_BACK=0").json).toMatchObject({ tls: "acme-ip", tlsIssuer: "acme" });
      expect(finish("IP_TLS=0 IP_FELL_BACK=1").json).toMatchObject({ tls: "http-fallback", tlsIssuer: null });
      expect(finish("IP_TLS=0 IP_FELL_BACK=0").json).toMatchObject({ tls: "none" });
    });
  });

  it("lower-cases the name and drops a trailing slash", () => {
    const r = run("ubuntu:24.04", [], { shell: `printf '203.0.113.7 deploy.example.com\\n203.0.113.7 nd-dns-check.deploy.example.com\\n' > /tmp/hosts && CAMP_INSTALL_HOSTS=/tmp/hosts sh /install/install.sh --dry-run --json --image example/x:1 --public-url 'https://Deploy.Example.COM/' --server-ip 203.0.113.7` });
    expect(r.json).toMatchObject({ ok: true, publicUrl: `https://${D}` });
  });

  it("skips the DNS check with the test authority, and says so", () => {
    const r = run("ubuntu:24.04", [], { env: { CAMP_TLS_ISSUER: "internal" }, shell: `sh /install/install.sh --dry-run --json --image example/x:1 --public-url https://${D} --server-ip 203.0.113.7` });
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ tlsIssuer: "internal", dnsCheck: "skipped" });
    expect(r.err).toContain("DNS check skipped");
  });

  it("rehearsal against Let's Encrypt's staging directory still checks DNS", () => {
    const r = ok([], { CAMP_TLS_ISSUER: "acme-staging" }, "");
    expect(r.code).toBe(31);
  });

  describe("exit 31: the domain does not lead to this server", () => {
    it("says the dashboard's record is missing, and the wildcard's, with the records to create, and changes nothing", () => {
      const r = ok([], {}, "");
      expect(r.code).toBe(31);
      expect(r.json).toMatchObject({ ok: false, dryRun: true, error: { code: "dns" } });
      const e = r.json.error as { message: string; hint: string };
      expect(e.message).toContain(`${D} has no A record`);
      expect(e.message).toContain(`nd-dns-check.${D} has no A record`);
      expect(e.message).toContain(`the wildcard record *.${D}`);
      expect(e.message).toContain("203.0.113.7");
      expect(e.hint).toContain(`${D} and *.${D}`);
      expect(e.hint).toContain("DNS only");
      expect(e.hint).toContain("orange cloud");
      expect(e.hint).toContain("Nothing was changed");
    });

    it("names only the wildcard when the dashboard's record is right", () => {
      const r = ok([], {}, `203.0.113.7 ${D}\\n`);
      expect(r.code).toBe(31);
      const m = (r.json.error as { message: string }).message;
      expect(m).toContain(`nd-dns-check.${D} has no A record`);
      expect(m).not.toContain(`${D} has no A record; `);
    });

    it("says where a record leads when it leads elsewhere, as a proxied record does", () => {
      const r = ok([], {}, `104.18.1.1 ${D}\\n203.0.113.7 nd-dns-check.${D}\\n`);
      expect(r.code).toBe(31);
      expect((r.json.error as { message: string }).message).toContain(`${D} resolves to 104.18.1.1, not to 203.0.113.7`);
    });

    it("is not satisfied by a name that also leads somewhere else", () => {
      expect(ok([], {}, `203.0.113.7 ${D}\\n198.51.100.4 ${D}\\n203.0.113.7 nd-dns-check.${D}\\n`).code).toBe(31);
    });

    it("warns about an IPv6 address the authority would try first, and still passes", () => {
      const r = ok([], {}, `203.0.113.7 ${D}\\n203.0.113.7 nd-dns-check.${D}\\n2001:db8::1 ${D}\\n`);
      expect(r.code).toBe(0);
      expect(r.err).toContain("also has an IPv6 address (2001:db8::1)");
    });

    it("is one of several failures a dry run reports", () => {
      const r = run("ubuntu:24.04", [], { env: { CAMP_INSTALL_MEM_MB: "1024" }, shell: `: > /tmp/hosts && CAMP_INSTALL_HOSTS=/tmp/hosts sh /install/install.sh --dry-run --json --image example/x:1 --public-url https://${D} --server-ip 203.0.113.7` });
      expect(r.code).toBe(13);
      expect((r.json.otherFailures as { code: string; exitCode: number }[]).find((f) => f.code === "dns")?.exitCode).toBe(31);
    });
  });

  describe("what is refused, with exit 2", () => {
    const withUrl = (url: string) => run("ubuntu:24.04", ["--dry-run", "--json", "--image", "example/x:1", "--public-url", `'${url}'`], { env: { CAMP_TLS_ISSUER: "internal" } });
    for (const [what, url, why] of [
      ["a name with one label", "https://localhost", "not a usable domain name"],
      ["a name that starts with a hyphen", "https://-a.example.com", "not a usable domain name"],
      ["an empty label", "https://a..example.com", "not a usable domain name"],
      ["an underscore", "https://a_b.example.com", "not a usable domain name"],
      ["a label over 63 characters", `https://${"a".repeat(64)}.example.com`, "not a usable domain name"],
      ["a name over 189 characters", `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(10)}.example.com`, "not a usable domain name"],
      ["a port", "https://deploy.example.com:8443", "has a port"],
    ] as const) {
      it(`${what}`, () => {
        const r = withUrl(url);
        expect(r.code).toBe(2);
        expect((r.json.error as { message: string }).message).toContain(why);
      });
    }

    it("http:// with a domain, and says why and what to use", () => {
      const r = withUrl("http://deploy.example.com");
      expect(r.code).toBe(2);
      const e = r.json.error as { message: string; hint: string };
      expect(e.message).toContain("A domain is only supported with HTTPS");
      expect(e.message).toContain("use https://deploy.example.com");
      expect(e.hint).toContain("https://<domain>");
    });

    it("the flags of domain mode in an install by IP address, so a mistake does not look like it worked", () => {
      const ip = ["--dry-run", "--json", "--image", "example/x:1", "--public-url", "http://203.0.113.7"];
      const a = run("ubuntu:24.04", [...ip, "--server-ip", "203.0.113.7"]);
      expect(a.code).toBe(2);
      expect((a.json.error as { message: string }).message).toContain("--server-ip is for a domain install");
      expect(run("ubuntu:24.04", [...ip, "--acme-email", "ops@example.com"]).code).toBe(2);
    });

    it("a --server-ip that is not an IPv4 address, an --acme-email that is not an email, an unknown CAMP_TLS_ISSUER", () => {
      const dom = (flags: string, env: Record<string, string> = { CAMP_TLS_ISSUER: "internal" }) =>
        run("ubuntu:24.04", [], { env, shell: `sh /install/install.sh --dry-run --json --image example/x:1 --public-url https://${D} ${flags}` });
      expect(dom("--server-ip 203.0.113").code).toBe(2);
      expect(dom("--server-ip 203.0.113.7 --acme-email nobody").code).toBe(2);
      const bad = dom("--server-ip 203.0.113.7", { CAMP_TLS_ISSUER: "letsencrypt" });
      expect(bad.code).toBe(2);
      expect((bad.json.error as { message: string }).message).toContain("CAMP_TLS_ISSUER must be acme, acme-staging or internal");
    });
  });

  it("exits 19 when it cannot tell this server's public address and none is given: behind NAT, the address found is private", () => {
    const r = run("ubuntu:24.04", [], { env: { CAMP_TLS_ISSUER: "internal" }, shell: `sh /install/install.sh --dry-run --json --image example/x:1 --public-url https://${D}` });
    expect(r.code).toBe(19);
    expect(r.json).toMatchObject({ ok: false, error: { code: "no_address" } });
    expect((r.json.error as { hint: string }).hint).toContain("--server-ip");
  });

  it("takes the contact address and the issuer through to the plan, and a re-run keeps what an earlier run saved", () => {
    const saved = "CAMP_NAME=nomad\\nCAMP_IMAGE=example/x:1\\nCAMP_POSTGRES_PASSWORD=pw\\nCAMP_PUBLIC_BASE_URL=https://deploy.example.com\\nCAMP_DATA_DIR=/var/lib/nomad\\nCAMP_HTTP_PORT=80\\nCAMP_HTTPS_PORT=443\\nCAMP_ADMIN_NET=10.255.77\\nCAMP_TLS_ISSUER=internal\\nCAMP_SERVER_IP=203.0.113.7\\nCAMP_ACME_EMAIL=ops@example.com\\n";
    const r = run("ubuntu:24.04", [], { shell: `mkdir -p /opt/nomad && printf '${saved}' > /opt/nomad/.env && touch /opt/nomad/.started && sh /install/install.sh --dry-run --json` });
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ mode: "domain", publicUrl: `https://${D}`, serverIp: "203.0.113.7", tlsIssuer: "internal", dnsCheck: "skipped" });
    expect(r.err).toContain("contact ops@example.com");
  });

  it("lets an install by IP address be run again with a domain (and back): the public address, unlike the name, ports and range, may change", () => {
    const saved = "CAMP_NAME=nomad\\nCAMP_IMAGE=example/x:1\\nCAMP_POSTGRES_PASSWORD=pw\\nCAMP_PUBLIC_BASE_URL=http://203.0.113.7\\nCAMP_DATA_DIR=/var/lib/nomad\\nCAMP_HTTP_PORT=80\\nCAMP_HTTPS_PORT=443\\nCAMP_ADMIN_NET=10.255.77\\n";
    const r = run("ubuntu:24.04", [], { env: { CAMP_TLS_ISSUER: "internal" }, shell: `mkdir -p /opt/nomad && printf '${saved}' > /opt/nomad/.env && touch /opt/nomad/.started && sh /install/install.sh --dry-run --json --public-url https://${D} --server-ip 203.0.113.7` });
    expect(r.code, r.err).toBe(0);
    expect(r.json).toMatchObject({ mode: "domain", publicUrl: `https://${D}` });
    const back = run("ubuntu:24.04", [], { shell: `mkdir -p /opt/nomad && printf '${saved.replace("http://203.0.113.7", `https://${D}`)}' > /opt/nomad/.env && touch /opt/nomad/.started && sh /install/install.sh --dry-run --json --public-url http://203.0.113.7` });
    expect(back.code, back.err).toBe(0);
    expect(back.json).toMatchObject({ mode: "ip", publicUrl: "http://203.0.113.7", serverIp: null });
  });

  it("compose passes the server's address, the issuer and the contact to the server, with Let's Encrypt as the default", () => {
    const env = (e: NodeJS.ProcessEnv) => composeConfig(e).services.server!.environment as Record<string, string>;
    expect(env(process.env)).toMatchObject({ CAMP_TLS_ISSUER: "acme", CAMP_SERVER_IP: "", CAMP_ACME_EMAIL: "" });
    expect(env({ ...process.env, CAMP_TLS_ISSUER: "internal", CAMP_SERVER_IP: "203.0.113.7", CAMP_ACME_EMAIL: "ops@example.com" })).toMatchObject({ CAMP_TLS_ISSUER: "internal", CAMP_SERVER_IP: "203.0.113.7", CAMP_ACME_EMAIL: "ops@example.com" });
  });
});

// The one-line install (task 7.7): `curl -fsSL <raw url>/install.sh | sudo sh -s -- --version 0.1.0 --public-url ...`. The script comes in on stdin,
// so nothing sits next to it; --version makes it download compose.yml, camp-admin and a copy of itself from the tag. `curl` here is a stub that
// answers from the mounted install folder and logs the addresses it was asked for, so the test needs no network and no release.
describe("install.sh piped from curl", () => {
  const digestRef = `ghcr.io/onenomad-llc/basecamp-server@sha256:${"ab".repeat(32)}`;
  // The stub also answers the release's SHA256SUMS from the mounted files (CURL_SUMS=wrong: a hash that matches nothing; incomplete: no entry for camp-admin).
  const stub = `cat > /usr/local/bin/curl <<'STUB'
#!/bin/sh
IMG=ghcr.io/onenomad-llc/basecamp-server@sha256:abababababababababababababababababababababababababababababababab
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done
echo "$url" >> /tmp/curl.log
[ -z "$CURL_FAIL" ] || exit 22
case "$url" in
  */image-digest) echo "$IMG" > "$out"; [ "$CURL_DIGEST" != tampered ] || echo "$IMG-x" > "$out" ;;
  */SHA256SUMS)
    (cd /install && sha256sum compose.yml camp-admin install.sh) > "$out"
    # CURL_DIGEST=none: a release from before the image-digest file existed.
    [ "$CURL_DIGEST" = none ] || { echo "$IMG" > /tmp/image-digest; (cd /tmp && sha256sum image-digest) >> "$out"; }
    [ "$CURL_SUMS" != wrong ] || sed -i 's/^[0-9a-f]\\{64\\}/0000000000000000000000000000000000000000000000000000000000000000/' "$out"
    [ "$CURL_SUMS" != incomplete ] || sed -i '/camp-admin/d' "$out" ;;
  *) cp "/install/$(basename "$url")" "$out" ;;
esac
STUB
chmod +x /usr/local/bin/curl`;
  const piped = (args: string[], env: Record<string, string> = {}) =>
    run("ubuntu:24.04", args, { env, shell: `${stub}\ncat /install/install.sh | sh -s -- ${args.join(" ")}; rc=$?; cat /tmp/curl.log >&2; exit $rc` });
  const flags = ["--dry-run", "--json", "--public-url", "http://203.0.113.7"];

  it("downloads the three files for the version from the tag and plans a pull of that version's image", () => {
    const r = piped([...flags, "--version", "0.1.0"]);
    expect(r.code, r.err).toBe(0);
    for (const f of ["compose.yml", "camp-admin", "install.sh"]) {
      expect(r.err).toContain(`https://raw.githubusercontent.com/OneNomad-LLC/basecamp/v0.1.0/install/${f}`);
    }
    expect(r.err).toContain("downloaded compose.yml, camp-admin and install.sh for version 0.1.0");
    expect(r.err).toContain("https://github.com/OneNomad-LLC/basecamp/releases/download/v0.1.0/SHA256SUMS");
    expect((r.json.plan as string[]).join("\n")).toContain(`pull the server image ${digestRef}`);
    expect(r.json).toMatchObject({ ok: true, dryRun: true });
  });

  it("checks the release's image-digest against SHA256SUMS and pulls the image by that digest", () => {
    const r = piped([...flags, "--version", "0.1.0"]);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("https://github.com/OneNomad-LLC/basecamp/releases/download/v0.1.0/image-digest");
    expect(r.err).toContain(`the server image is pinned by digest: ${digestRef}`);
    const tampered = piped([...flags, "--version", "0.1.0"], { CURL_DIGEST: "tampered" });
    expect(tampered.code, tampered.err).toBe(20);
    expect(tampered.err).toContain("FAIL  files_checksum");
  });

  it("falls back to the version's tag, with a warning, for a release that has no image-digest file", () => {
    const r = piped([...flags, "--version", "0.1.0"], { CURL_DIGEST: "none" });
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain("warning: release v0.1.0 has no image-digest file");
    expect(r.err).not.toContain("releases/download/v0.1.0/image-digest");
    expect((r.json.plan as string[]).join("\n")).toContain("pull the server image ghcr.io/onenomad-llc/basecamp-server:0.1.0");
  });

  it("an explicit --image still wins over the version's image", () => {
    const r = piped([...flags, "--version", "0.1.0", "--image", "registry.example.test/x:9"]);
    expect(r.code, r.err).toBe(0);
    expect((r.json.plan as string[]).join("\n")).toContain("pull the server image registry.example.test/x:9");
  });

  it("without --version there is nothing to download: it says so and exits 20", () => {
    const r = piped([...flags, "--image", "registry.example.test/x:9"]);
    expect(r.code).toBe(20);
    expect(r.json).toMatchObject({ error: { code: "files_missing" } });
    expect((r.json.error as { hint: string }).hint).toContain("--version");
  });

  it("exits 20 naming the address when the download fails (no such release), and 2 for a version that is not one", () => {
    const missing = piped([...flags, "--version", "0.1.0"], { CURL_FAIL: "1" });
    expect(missing.code).toBe(20);
    expect((missing.json.error as { message: string }).message).toContain("raw.githubusercontent.com/OneNomad-LLC/basecamp/v0.1.0/install/compose.yml");
    expect(piped([...flags, "--version", "latest"]).code).toBe(2);
  });

  it("refuses files that do not match the release's SHA256SUMS, or that it has no entry for, and plans nothing", () => {
    for (const CURL_SUMS of ["wrong", "incomplete"]) {
      const r = piped([...flags, "--version", "0.1.0"], { CURL_SUMS });
      expect(r.code, CURL_SUMS).toBe(20);
      expect(r.json).toMatchObject({ ok: false });
      expect(r.err).toContain("FAIL  files_checksum");
      expect(r.err).not.toContain("ok    downloaded");
    }
  });
});
