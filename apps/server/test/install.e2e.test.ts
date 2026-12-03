import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A real, non-dry-run install: install.sh runs inside an Ubuntu container that has the host's Docker socket,
// so the three platform containers start as siblings on the host's daemon (names, networks and volumes carry
// a random prefix, and everything is removed afterwards). It builds the server image and the builder image
// and pulls Postgres and Caddy: a couple of minutes the first time. Not in the quick suite:
//   ND_INSTALL_E2E=1 pnpm exec vitest run apps/server/test/install.e2e.test.ts
// The install and data directories are host (Docker VM) paths mounted at the same path in the container, so
// the daemon and the script agree on them.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const id = `ndt${randomBytes(3).toString("hex")}`;
const hostDir = `/tmp/${id}`;
const httpPort = String(20000 + Math.floor(Math.random() * 10000));
const adminNet = `10.${200 + Math.floor(Math.random() * 50)}.${Math.floor(Math.random() * 250)}`;
const testImage = "nd-install-test:ubuntu24";

const docker = (args: string[], input?: string) => spawnSync("docker", args, { encoding: "utf8", input });

function install(extra: string[]) {
  const r = docker([
    "run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${root}:/src:ro`, "-v", `${hostDir}:${hostDir}`,
    "-e", `ND_INSTALL_NAME=${id}`, "-e", `ND_INSTALL_DIR=${hostDir}/opt`, "-e", `ND_INSTALL_HTTP_PORT=${httpPort}`,
    "-e", `ND_INSTALL_HTTPS_PORT=${Number(httpPort) + 1}`, "-e", `ND_INSTALL_ADMIN_NET=${adminNet}`,
    testImage, "sh", "/src/install/install.sh", "--json", "--build-from", "/src", "--data-dir", `${hostDir}/data`, ...extra,
  ]);
  return { code: r.status, err: r.stderr, json: JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown> };
}

describe.skipIf(!process.env.ND_INSTALL_E2E)("install.sh, a real install", () => {
  beforeAll(() => {
    // The installer container needs the Docker CLI with the compose and buildx plugins (a real server gets both from Docker's apt repository); the script itself brings neither.
    const dockerfile = "FROM docker:29-cli AS cli\nFROM ubuntu:24.04\nCOPY --from=cli /usr/local/bin/docker /usr/local/bin/docker\nCOPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/\n";
    expect(docker(["build", "-q", "-t", testImage, "-"], dockerfile).status).toBe(0);
    docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "mkdir", "-p", `/t/${id}`]);
  }, 300_000);

  afterAll(() => {
    docker(["rm", "-f", `${id}-server`, `${id}-postgres`, `${id}-caddy`]);
    for (const n of [`${id}-apps`, `${id}_db`, `${id}_edge`, `${id}_admin`]) docker(["network", "rm", n]);
    for (const v of [`${id}_pgdata`, `${id}_caddy_data`, `${id}_caddy_config`]) docker(["volume", "rm", v]);
    docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "rm", "-rf", `/t/${id}`]);
  }, 120_000);

  it("installs, answers, hands out a setup link, and a second run changes nothing", () => {
    const first = install(["--public-url", "http://203.0.113.9"]);
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({ ok: true, publicUrl: "http://203.0.113.9", setupComplete: false, dataDir: `${hostDir}/data` });
    expect(first.json.setupUrl).toMatch(/^http:\/\/203\.0\.113\.9\/setup#token=/);
    expect(first.json.changed).toEqual(["postgres", "server", "caddy"]);

    // The server answers through Caddy, by host name, and Postgres is not published.
    const viaCaddy = docker(["exec", `${id}-caddy`, "wget", "-qO-", "--header=Host: 203.0.113.9", "http://127.0.0.1/v1/health"]);
    expect(JSON.parse(viaCaddy.stdout)).toMatchObject({ status: "ok", checks: { database: "ok", proxy: "ok" } });
    expect(docker(["port", `${id}-postgres`]).stdout.trim()).toBe("");
    const status = docker(["exec", `${id}-server`, "node", "src/admin/cli.ts", "status", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, setupComplete: false });

    // Second run: nothing recreated, nothing restarted, same key, and a fresh setup link.
    const second = install([]);
    expect(second.code).toBe(0);
    expect(second.json).toMatchObject({ ok: true, publicUrl: "http://203.0.113.9", changed: [] });
    expect(second.json.setupUrl).not.toBe(first.json.setupUrl);
  }, 900_000);
});
