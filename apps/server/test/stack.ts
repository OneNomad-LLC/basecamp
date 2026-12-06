import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";

// Helpers for tests that install a whole Nomad Basecamp stack on this machine's Docker daemon: names with a random
// prefix, the installer run either inside an Ubuntu container (the Windows and macOS development machines, where
// the host has no Linux and no systemd) or directly on the host (a Linux CI runner), and plain HTTP to Caddy's
// published port with a chosen Host header. Used by e2e/core-loop.test.ts.

export const docker = (args: string[], input?: string) => spawnSync("docker", args, { encoding: "utf8", input });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(what: string, seconds: number, probe: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> {
  for (let i = 0; i < seconds; i++) {
    const v = await probe();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`Gave up waiting for ${what} after ${seconds} seconds.`);
}

/** The documentation-range address (RFC 5737) the test installs under: it is never routable, so every request to it is sent to Caddy by hand. */
export const publicHost = "203.0.113.9";
export const publicUrl = `http://${publicHost}`;
const testImage = "nd-install-test:ubuntu24";

export interface Stack {
  id: string;
  hostDir: string;
  httpPort: number;
  /** Caddy's published HTTPS port on this machine (domain mode). */
  httpsPort: number;
  adminNet: string;
  names: { server: string; postgres: string; caddy: string; apps: string; client: string };
  /** Runs install.sh from `root` the way the guide runs it, plus the test-only overrides. `extra` is the guide's flags; `env` more settings for this run (CAMP_TLS_ISSUER, CAMP_INSTALL_HOSTS). */
  install(extra: string[], env?: Record<string, string>, o?: { noBuild?: boolean }): { code: number | null; stderr: string; json: Record<string, unknown> };
  prepare(): void;
  /** Removes the three containers, the networks, the volumes and the install directory of this stack, nothing else. */
  removeStack(): void;
}

export function newStack(root: string, onHost: boolean): Stack {
  const id = `ndc${randomBytes(3).toString("hex")}`;
  const hostDir = `/tmp/${id}`;
  const httpPort = 20000 + Math.floor(Math.random() * 10000);
  const adminNet = `10.${200 + Math.floor(Math.random() * 50)}.${Math.floor(Math.random() * 250)}`;
  const names = { server: `${id}-server`, postgres: `${id}-postgres`, caddy: `${id}-caddy`, apps: `${id}-apps`, client: `${id}-client` };
  const overrides = {
    CAMP_INSTALL_NAME: id, CAMP_INSTALL_DIR: `${hostDir}/opt`, CAMP_INSTALL_HTTP_PORT: String(httpPort), CAMP_INSTALL_HTTPS_PORT: String(httpPort + 1),
    CAMP_INSTALL_ADMIN_NET: adminNet,
    // The installed server clears unused image layers on the whole daemon when it starts; where the daemon is shared with
    // other test runs that breaks their builds (B19). The compose file passes this to the server (install/compose.yml:
    // `CAMP_PRUNE_IMAGE_LAYERS: ${CAMP_PRUNE_IMAGE_LAYERS:-true}`); a server whose compose file lacks the line ignores it.
    CAMP_PRUNE_IMAGE_LAYERS: "false",
    // In the installer container it cannot load an AppArmor profile or add host firewall rules (task 1.52). On a CI runner it runs on the
    // host as on a real server and does both: without the profile Ubuntu's AppArmor stops the automatic builder.
    ...(onHost ? {} : { CAMP_INSTALL_BUILDER_HOST_RULES: "skip" }),
    // On a CI runner camp-admin goes under the stack's own directory, so it is removed with it; in the installer container it goes to /usr/local/bin there.
    ...(onHost ? { CAMP_INSTALL_BIN: `${hostDir}/bin` } : {}),
  };
  return {
    id, hostDir, httpPort, httpsPort: httpPort + 1, adminNet, names,
    prepare() {
      if (onHost) { spawnSync("sudo", ["mkdir", "-p", hostDir]); return; }
      // The installer container needs the Docker CLI with the compose and buildx plugins (a real server gets both from Docker's apt repository).
      const dockerfile = "FROM docker:29-cli AS cli\nFROM ubuntu:24.04\nCOPY --from=cli /usr/local/bin/docker /usr/local/bin/docker\nCOPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/\n";
      if (docker(["build", "-q", "-t", testImage, "-"], dockerfile).status !== 0) throw new Error("could not build the installer's test image");
      // hostDir is a path on the Docker VM, mounted at the same path in the installer container, so the daemon and the script agree on it.
      docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "mkdir", "-p", `/t/${id}`]);
    },
    install(extra, env = {}, o = {}) {
      const src = onHost ? root : "/src";
      const args = ["sh", `${src}/install/install.sh`, "--json", ...(o.noBuild ? [] : ["--build-from", src]), "--data-dir", `${hostDir}/data`, ...extra];
      const all = { ...overrides, ...env };
      const r = onHost
        ? spawnSync("sudo", ["env", ...Object.entries(all).map(([k, v]) => `${k}=${v}`), ...args], { encoding: "utf8" })
        : docker([
          "run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${root}:/src:ro`, "-v", `${hostDir}:${hostDir}`,
          ...Object.entries(all).flatMap(([k, v]) => ["-e", `${k}=${v}`]), testImage, ...args,
        ]);
      return { code: r.status, stderr: r.stderr, json: JSON.parse(r.stdout.trim().split("\n").at(-1) || "{}") as Record<string, unknown> };
    },
    removeStack() {
      docker(["rm", "-f", names.client, names.server, names.postgres, names.caddy]);
      // `<name>-build` is the automatic builder's own network (task 1.52); leaving it behind fills Docker's address pools.
      for (const n of [names.apps, `${id}_db`, `${id}_edge`, `${id}_admin`, `${id}-build`]) docker(["network", "rm", n]);
      for (const v of [`${id}_pgdata`, `${id}_caddy_data`, `${id}_caddy_config`]) docker(["volume", "rm", v]);
      if (onHost) spawnSync("sudo", ["rm", "-rf", hostDir]);
      else docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "rm", "-rf", `/t/${id}`]);
    },
  };
}

export interface Answer { status?: number; headers?: http.IncomingHttpHeaders; body: string; error?: string }

/** One request to Caddy's published port on this machine, as a visitor to `host`: Caddy routes by Host, and the documentation-range address cannot be reached any other way. A new connection each time. */
export function viaPort(port: number, host: string, path: string, o: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<Answer> {
  return new Promise((done) => {
    const r = http.request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { ...o.headers, host }, agent: false, timeout: 15_000 }, (x) => {
      const chunks: Buffer[] = [];
      x.on("data", (c: Buffer) => chunks.push(c));
      x.on("end", () => done({ status: x.statusCode, headers: x.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", (e: NodeJS.ErrnoException) => done({ body: "", error: e.code ?? e.message }));
    r.end(o.body);
  });
}

export interface SecureAnswer extends Answer { cert?: { names: string; serial: string; issuer: string } }

/**
 * The same over HTTPS (domain mode): Caddy's published HTTPS port with `host` as the server name and the Host header, and the
 * certificate checked for real against `ca` (Caddy's own test authority's root, read from its container): the chain, the
 * name and the dates, as a browser that trusted that root would. `error` carries Node's verification code when it fails.
 */
export function viaHttps(port: number, host: string, path: string, ca: string, o: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {}): Promise<SecureAnswer> {
  return new Promise((done) => {
    const r = https.request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { ...o.headers, host }, servername: host, ca, agent: false, timeout: 15_000 }, (x) => {
      const chunks: Buffer[] = [];
      x.on("data", (c: Buffer) => chunks.push(c));
      x.on("end", () => {
        const c = (x.socket as import("node:tls").TLSSocket).getPeerCertificate();
        done({ status: x.statusCode, headers: x.headers, body: Buffer.concat(chunks).toString("utf8"), cert: { names: c.subjectaltname ?? "", serial: c.serialNumber, issuer: String(c.issuer?.CN ?? "") } });
      });
    });
    r.on("timeout", () => r.destroy(new Error("timeout")));
    r.on("error", (e: NodeJS.ErrnoException) => done({ body: "", error: e.code ?? e.message }));
    r.end(o.body);
  });
}

/** A local address that forwards everything to Caddy's published port with the public address as Host. It lets the real `camp` (which cannot set a Host header) talk to the installed server. Streams, so build logs arrive live. */
export async function startForwarder(port: number, host: string): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const up = http.request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: { ...req.headers, host }, agent: false }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => res.destroy());
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port: local } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${local}`, close: () => { server.closeAllConnections(); server.close(); } };
}
