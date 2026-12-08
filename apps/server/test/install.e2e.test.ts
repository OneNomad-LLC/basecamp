import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create } from "tar";
import { afterAll, beforeAll, expect, it } from "vitest";
import { slowDescribe } from "./slow.ts";

// A real, non-dry-run install: install.sh runs inside an Ubuntu container that has the host's Docker socket,
// so the three platform containers start as siblings on the host's daemon (names, networks and volumes carry
// a random prefix, and everything is removed afterwards). It builds the server image and the builder image
// and pulls Postgres and Caddy: a couple of minutes the first time. Not in the default run (one switch for every
// slow test, see test/slow.ts):
//   CAMP_SLOW_TESTS=1 pnpm exec vitest run apps/server/test/install.e2e.test.ts
// The install and data directories are host (Docker VM) paths mounted at the same path in the container, so
// the daemon and the script agree on them.
//
// After the install it checks that the stack can deploy (task 1.43):
//   - who the server believes about the caller's address (forged X-Forwarded-For), and what an app container can reach;
//   - a deployment built and deployed by the real jobs inside the installed server container, fetched through Caddy;
//   - a deployment that fails its health check leaves the first one serving;
//   - the public address still reaches the server, and the app still answers, after a deploy and a server restart.
// Driven through HTTP: setup (owner), project, app, source upload, the public address, the app's address.
// Driven by inserting rows (the deployment endpoints come with task 1.27): the deployment row and its build job,
// written by a script that runs inside the server container with the server's own code. Everything after that is
// the real build job, deploy job, health check and Caddy route switch.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const id = `ndt${randomBytes(3).toString("hex")}`;
const hostDir = `/tmp/${id}`;
const httpPort = String(20000 + Math.floor(Math.random() * 10000));
const adminNet = `10.${200 + Math.floor(Math.random() * 50)}.${Math.floor(Math.random() * 250)}`;
const testImage = "nd-install-test:ubuntu24";
const nodeImage = "node:24.23.0-bookworm-slim";
const publicHost = "203.0.113.9";
const server = `${id}-server`;
const postgres = `${id}-postgres`;
const caddy = `${id}-caddy`;
const apps = `${id}-apps`;
const client = `${id}-client`; // stands in for an app container: on the apps network and nothing else
const clash = `${id}-clash`; // a network that takes the range the first install attempt asks for
const tmp = mkdtempSync(join(tmpdir(), "nd-e2e-"));

const docker = (args: string[], input?: string) => spawnSync("docker", args, { encoding: "utf8", input });

function install(extra: string[], net = adminNet, build = true) {
  const r = docker([
    "run", "--rm", "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${root}:/src:ro`, "-v", `${hostDir}:${hostDir}`,
    "-e", `CAMP_INSTALL_NAME=${id}`, "-e", `CAMP_INSTALL_DIR=${hostDir}/opt`, "-e", `CAMP_INSTALL_HTTP_PORT=${httpPort}`,
    "-e", `CAMP_INSTALL_HTTPS_PORT=${Number(httpPort) + 1}`, "-e", `CAMP_INSTALL_ADMIN_NET=${net}`,
    // The installed server would clear unused image layers on the whole daemon at each start, breaking builds of other tests (B19).
    "-e", "CAMP_PRUNE_IMAGE_LAYERS=false",
    // The script runs in a container here, so iptables rules would land in the container, not on the host. The rules are tested in builder-confinement.test.ts.
    "-e", "CAMP_INSTALL_BUILDER_HOST_RULES=skip",
    testImage, "sh", "/src/install/install.sh", "--json", ...(build ? ["--build-from", "/src"] : []), "--data-dir", `${hostDir}/data`, ...extra,
  ]);
  return { code: r.status, err: r.stderr, json: JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown> };
}

// ---- helpers: HTTP and TCP from a container that is only on the apps network, SQL, and code inside the server ----

interface Answer { status?: number; headers?: Record<string, string | string[]>; body?: string; error?: string; tcp?: string }

// Runs in the client container (Node 24). The request arrives as the constant REQ, so nothing needs shell quoting.
const prelude = `
const http = require("node:http"), net = require("node:net");
const call = (o) => new Promise((done) => {
  const r = http.request(o.url, { method: o.method || "GET", headers: o.headers || {}, timeout: 8000, agent: false }, (x) => {
    const chunks = []; x.on("data", (c) => chunks.push(c));
    x.on("end", () => done({ status: x.statusCode, headers: x.headers, body: Buffer.concat(chunks).toString("utf8") }));
  });
  r.on("timeout", () => r.destroy(new Error("timeout")));
  r.on("error", (e) => done({ error: e.code || e.message }));
  r.end(o.bodyBase64 ? Buffer.from(o.bodyBase64, "base64") : o.body);
});
const tcp = (host, port) => new Promise((done) => {
  const s = net.connect({ host, port, timeout: 3000 });
  s.on("connect", () => { s.destroy(); done({ tcp: "open" }); });
  s.on("timeout", () => { s.destroy(); done({ tcp: "timeout" }); });
  s.on("error", (e) => done({ tcp: e.code || e.message }));
});
(REQ.tcp ? tcp(REQ.tcp.host, REQ.tcp.port) : call(REQ)).then((r) => console.log(JSON.stringify(r)));
`;

interface Req { url?: string; method?: string; headers?: Record<string, string>; body?: string; bodyBase64?: string; tcp?: { host: string; port: number } }
const ask = (req: Req): Answer => {
  const r = docker(["exec", "-i", client, "node", "-"], `const REQ = ${JSON.stringify(req)};\n${prelude}`);
  try { return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "") as Answer; } catch { throw new Error(`The client container gave no answer: ${r.stdout} ${r.stderr}`); }
};

const origin = `http://${publicHost}`;
/** Through Caddy, as a visitor to `host` (the public address by default). */
const viaCaddy = (path: string, o: Omit<Req, "url"> & { host?: string; cookie?: string } = {}): Answer =>
  ask({ ...o, url: `http://${caddy}${path}`, headers: { host: o.host ?? publicHost, origin, ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers } });
const json = (a: Answer): Record<string, unknown> => JSON.parse(a.body ?? "{}") as Record<string, unknown>;
const post = (path: string, body: unknown, cookie?: string, extra: Record<string, string> = {}) =>
  viaCaddy(path, { method: "POST", body: JSON.stringify(body), cookie, headers: { "content-type": "application/json", ...extra } });

const sql = (q: string) => docker(["exec", postgres, "psql", "-U", "nomad", "-d", "nomad", "-tAc", q]).stdout.trim();
const inServer = (script: string) => {
  const r = docker(["exec", "-i", server, "node", "--input-type=module", "-"], script);
  if (r.status !== 0) throw new Error(`script in the server container failed: ${r.stderr}`);
  return r.stdout.trim();
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, seconds: number, probe: () => T | undefined | false): Promise<T> {
  for (let i = 0; i < seconds; i++) {
    const v = probe();
    if (v) return v;
    await sleep(1000);
  }
  throw new Error(`Gave up waiting for ${what} after ${seconds} seconds.`);
}

/** A gzipped tar of a folder holding one Dockerfile, the way the CLI would send it. */
async function sourceArchive(dockerfile: string): Promise<Buffer> {
  const dir = mkdtempSync(join(tmp, "src-"));
  writeFileSync(join(dir, "Dockerfile"), dockerfile);
  const file = join(tmp, `${randomBytes(4).toString("hex")}.tgz`);
  await create({ gzip: true, cwd: dir, portable: true, file }, ["Dockerfile"]);
  return readFileSync(file);
}

function upload(cookie: string, archive: Buffer): string {
  const boundary = `----nd${randomBytes(6).toString("hex")}`;
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="src.tgz"\r\nContent-Type: application/gzip\r\n\r\n`;
  const body = Buffer.concat([Buffer.from(head), archive, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const a = viaCaddy("/v1/projects/demo/apps/web/uploads", { method: "POST", cookie, bodyBase64: body.toString("base64"), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } });
  expect(a.status, a.body).toBe(201);
  return json(a).id as string;
}

/** What task 1.27's POST .../deployments will do: a queued deployment row and its build job, in one transaction. */
function startDeployment(appId: string, uploadId: string): string {
  return inServer(`
const src = "/app/apps/server/src/";
const { createDb, closeDb } = await import(src + "db/client.ts");
const s = await import(src + "db/schema.ts");
const { enqueueBuild } = await import(src + "build/build.job.ts");
const { newId, idPrefixes } = await import("@onenomad/schema/ids");
const { deploymentStepNames } = await import("@onenomad/schema/entities/deployment");
const { eq } = await import("drizzle-orm");
const db = createDb(process.env.CAMP_DATABASE_URL);
const [a] = await db.select().from(s.app).where(eq(s.app.id, ${JSON.stringify(appId)}));
const [env] = await db.select().from(s.environment).where(eq(s.environment.appId, a.id));
const [owner] = await db.select().from(s.user).where(eq(s.user.organisationId, a.organisationId));
const id = newId(idPrefixes.deployment);
await db.transaction(async (tx) => {
  await tx.insert(s.deployment).values({
    id, organisationId: a.organisationId, appId: a.id, environmentId: env.id, ref: "e2e-" + id, sourceUploadId: ${JSON.stringify(uploadId)},
    status: "queued", steps: deploymentStepNames.map((name) => ({ name, status: "pending", startedAt: null, finishedAt: null })),
    actorType: "user", actorUserId: owner.id,
  });
  await enqueueBuild(tx, { id, organisationId: a.organisationId });
});
console.log(id);
await closeDb(db);
`);
}

const statusOf = (deploymentId: string) => sql(`select status from deployment where id = '${deploymentId}'`);
async function finished(deploymentId: string): Promise<string> {
  return until(`deployment ${deploymentId} to finish`, 300, () => {
    const s = statusOf(deploymentId);
    return s === "live" || s === "failed" || s === "cancelled" ? s : false;
  });
}

const listenWith = `FROM busybox:1.36\nRUN mkdir /www && echo "hello from e2e" > /www/index.html\nCMD ["sh", "-c", "exec httpd -f -p $PORT -h /www"]\n`;
const crashes = `FROM busybox:1.36\nCMD ["sh", "-c", "echo crashing on purpose; exit 3"]\n`;

slowDescribe("install.sh, a real install", () => {
  let setupUrl = "";
  let cookie = "";
  let clientIp = "";
  let appId = "";
  let projectId = "";
  let firstDeployment = "";
  let upgradeImage = "";
  const appHost = `web-demo.${publicHost.replaceAll(".", "-")}.sslip.io`;

  beforeAll(() => {
    // The installer container needs the Docker CLI with the compose and buildx plugins (a real server gets both from Docker's apt repository); the script itself brings neither.
    const dockerfile = "FROM docker:29-cli AS cli\nFROM ubuntu:24.04\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*\nCOPY --from=cli /usr/local/bin/docker /usr/local/bin/docker\nCOPY --from=cli /usr/local/libexec/docker/cli-plugins/ /usr/local/libexec/docker/cli-plugins/\n";
    expect(docker(["build", "-q", "-t", testImage, "-"], dockerfile).status).toBe(0);
    docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "mkdir", "-p", `/t/${id}`]);
  }, 300_000);

  afterAll(() => {
    // The app containers, images and cache volume the server made, found by their owner label.
    const owned = appId ? ["--filter", `label=dev.nomad-deploy.app=${appId}`] : [];
    if (appId) {
      const containers = docker(["ps", "-aq", ...owned]).stdout.split(/\s+/).filter(Boolean);
      if (containers.length) docker(["rm", "-f", ...containers]);
    }
    docker(["rm", "-f", client, server, postgres, caddy]);
    if (upgradeImage) docker(["rmi", "--no-prune", upgradeImage]);
    if (appId) {
      const images = docker(["images", "-q", ...owned]).stdout.split(/\s+/).filter(Boolean);
      // --no-prune: a plain rmi also deletes untagged parent layers, which a build elsewhere on this daemon may be using (task 1.46).
      if (images.length) docker(["rmi", "--no-prune", "-f", ...images]);
      docker(["volume", "rm", `nomad-buildcache-${appId}`]);
    }
    for (const n of [apps, `${id}_db`, `${id}_edge`, `${id}_admin`, `${id}-build`, clash, ...(projectId ? [`nomad-prj-${projectId}`] : [])]) docker(["network", "rm", n]);
    for (const v of [`${id}_pgdata`, `${id}_caddy_data`, `${id}_caddy_config`]) docker(["volume", "rm", v]);
    docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "rm", "-rf", `/t/${id}`]);
    rmSync(tmp, { recursive: true, force: true });
  }, 120_000);

  it("installs, answers, hands out a setup link, and a second run changes nothing", () => {
    // D5: the way out of a clashing admin range (exit 22) is to run again with another range. Occupy a range, install
    // into it, then retry with the free one: that retry used to be refused as "conflicts with the existing install".
    const clashNet = `10.199.${Math.floor(Math.random() * 250)}`;
    expect(docker(["network", "create", "--subnet", `${clashNet}.0/24`, clash]).status).toBe(0);
    const clashed = install(["--public-url", origin], clashNet);
    expect(clashed.code, clashed.err.slice(-1500)).toBe(22);
    expect(clashed.json).toMatchObject({ ok: false, error: { code: "start" } });
    docker(["network", "rm", clash]);

    const first = install(["--public-url", origin]);
    expect(first.code, first.err.slice(-1500)).toBe(0);
    expect(first.err).toContain("never started the server");
    expect(first.json).toMatchObject({ ok: true, publicUrl: origin, setupComplete: false, dataDir: `${hostDir}/data` });
    expect(first.json.setupUrl).toMatch(/^http:\/\/203\.0\.113\.9\/setup#token=/);
    // Postgres is already there: the attempt that hit the clash started it before it failed on the admin network.
    expect(first.json.changed).toEqual(["server", "caddy"]);

    // The server answers through Caddy, by host name, and Postgres is not published.
    const viaCaddyHealth = docker(["exec", caddy, "wget", "-qO-", `--header=Host: ${publicHost}`, "http://127.0.0.1/v1/health"]);
    expect(JSON.parse(viaCaddyHealth.stdout)).toMatchObject({ status: "ok", checks: { database: "ok", proxy: "ok" } });
    expect(docker(["port", postgres]).stdout.trim()).toBe("");
    const status = docker(["exec", server, "node", "src/admin/cli.ts", "status", "--json"]);
    expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, setupComplete: false });
    // B19: the installer carried CAMP_PRUNE_IMAGE_LAYERS through the env file and compose, so the server cleared no layers at start.
    const serverLog = docker(["logs", server]);
    expect(serverLog.stdout + serverLog.stderr).toContain("Not clearing unused image layers");

    // The server is on the apps network (its health check of a new app container needs that), Caddy is on it too,
    // and the app network is the one the installer made, not one the deploy job made.
    const nets = (name: string) => Object.keys((JSON.parse(docker(["inspect", name]).stdout) as { NetworkSettings: { Networks: object } }[])[0]!.NetworkSettings.Networks).sort();
    expect(nets(server)).toEqual([apps, `${id}_admin`, `${id}_db`].sort());
    expect(nets(caddy)).toEqual([apps, `${id}_admin`].sort());
    expect(nets(postgres)).toEqual([`${id}_db`]);

    // Second run: nothing recreated, nothing restarted, same key, and a fresh setup link.
    const second = install([]);
    expect(second.code).toBe(0);
    expect(second.json).toMatchObject({ ok: true, publicUrl: origin, changed: [] });
    expect(second.json.setupUrl).not.toBe(first.json.setupUrl);
    setupUrl = second.json.setupUrl as string;

    // D4: no lock is left behind, and D5: the install is marked as started.
    const left = docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "sh", "-c", `test -e /t/${id}/opt.lock && echo lock-left || echo lock-gone; test -e /t/${id}/opt/.started && echo started`]).stdout;
    expect(left).toBe("lock-gone\nstarted\n");
    // D15: the data folder, the uploads and logs folder and the key's folder are private to root.
    const modes = docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "stat", "-c", "%a %n", `/t/${id}/data`, `/t/${id}/data/data`, `/t/${id}/data/secrets`, `/t/${id}/opt/.env`]).stdout.trim().split("\n");
    expect(modes.map((m) => m.split(" ")[0])).toEqual(["700", "700", "700", "600"]);
  }, 900_000);

  it("believes forwarded addresses from Caddy only, and an app container reaches the server's API but not Postgres or Caddy's admin API", () => {
    expect(docker(["run", "-d", "--name", client, "--network", apps, nodeImage, "sleep", "3600"]).status).toBe(0);
    clientIp = (JSON.parse(docker(["inspect", client]).stdout) as { NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }[])[0]!.NetworkSettings.Networks[apps]!.IPAddress;
    expect(clientIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

    // 1. Through Caddy with a forged header: Caddy replaces it with the real client, and the server believes Caddy.
    const setup = post("/v1/auth/setup", { setupToken: setupUrl.split("#token=")[1], email: "owner@example.test", password: "correct horse battery staple" }, undefined, { "x-forwarded-for": "9.9.9.9" });
    expect(setup.status, setup.body).toBe(201);
    cookie = (setup.headers?.["set-cookie"] as string[]).map((c) => c.split(";")[0]).join("; ");
    // 2. Straight to the server from the apps network with a forged header: not believed.
    const direct = ask({
      url: "http://server:3000/v1/auth/sign-in", method: "POST", body: JSON.stringify({ email: "owner@example.test", password: "correct horse battery staple" }),
      headers: { "content-type": "application/json", origin, "x-forwarded-for": "8.8.8.8" },
    });
    expect(direct.status, direct.body).toBe(200);
    // 3. Through Caddy, nothing forged.
    expect(post("/v1/auth/sign-in", { email: "owner@example.test", password: "correct horse battery staple" }).status).toBe(200);

    const recorded = sql("select action || ' ' || ip from audit_event where action in ('auth.setup', 'auth.sign_in') order by created_at, id").split("\n");
    // The server's own view of the caller is the container's real address in all three: never the forged one,
    // never Caddy's address on the admin network (which it would be if it believed nobody).
    expect(recorded).toEqual([`auth.setup ${clientIp}`, `auth.sign_in ${clientIp}`, `auth.sign_in ${clientIp}`]);
    expect(clientIp).not.toBe(`${adminNet}.2`);

    // What an app container can reach: the server's API port (the same API as the public address, which needs a session or token)...
    const health = ask({ url: "http://server:3000/v1/health" });
    expect(health.status).toBe(200);
    expect(ask({ url: "http://server:3000/v1/projects" }).status).toBe(401);
    // ...and what it cannot: Postgres (by name, and by its address on the db network), and Caddy's admin API
    // (on the admin network's address, and on Caddy's apps-network name, where nothing listens).
    const postgresIp = Object.values((JSON.parse(docker(["inspect", postgres]).stdout) as { NetworkSettings: { Networks: Record<string, { IPAddress: string }> } }[])[0]!.NetworkSettings.Networks)[0]!.IPAddress;
    for (const target of [{ host: postgres, port: 5432 }, { host: "postgres", port: 5432 }, { host: postgresIp, port: 5432 }, { host: `${adminNet}.2`, port: 2019 }, { host: caddy, port: 2019 }, { host: `${adminNet}.3`, port: 3000 }]) {
      expect(ask({ tcp: target }).tcp, `${target.host}:${target.port}`).not.toBe("open");
    }
  }, 120_000);

  it("deploys an app through the real jobs, serves it through Caddy, and keeps it serving when the next deployment fails", async () => {
    // Over HTTP: project, app, upload. The owner is signed in by the cookie from setup.
    const project = post("/v1/projects", { name: "Demo" }, cookie);
    expect(project.status, project.body).toBe(201);
    expect(json(project).slug).toBe("demo");
    projectId = json(project).id as string;
    const created = post("/v1/projects/demo/apps", { name: "Web" }, cookie);
    expect(created.status, created.body).toBe(201);
    appId = json(created).id as string;

    // Where the job will run: inside the server container, which is on a Linux daemon's network, so it reaches new containers by address.
    expect(inServer(`const m = await import("/app/apps/server/src/deploy/deploy.job.ts"); console.log(m.defaultReach());`)).toBe("internal");

    firstDeployment = startDeployment(appId, upload(cookie, await sourceArchive(listenWith)));
    expect(await finished(firstDeployment), sql(`select failure from deployment where id = '${firstDeployment}'`)).toBe("live");

    // A fresh install is at the current host level, so the app container is on its project's network and nothing else, and the health
    // check URL the job built answers from the server.
    const container = `nd-${firstDeployment}`;
    const attached = Object.keys((JSON.parse(docker(["inspect", container]).stdout) as { NetworkSettings: { Networks: object } }[])[0]!.NetworkSettings.Networks);
    expect(attached).toEqual([`nomad-prj-${projectId}`]);
    expect(inServer(`
const { inspectContainer } = await import("/app/apps/server/src/docker/containers.ts");
const a = (await inspectContainer(${JSON.stringify(container)})).internalAddress;
const r = await fetch("http://" + a.host + ":" + a.port + "/");
console.log(r.status);`)).toBe("200");

    // A visitor to the app's address reaches the app; the public address still reaches the server.
    const app = viaCaddy("/", { host: appHost });
    expect(app.status, app.error).toBe(200);
    expect(app.body).toContain("hello from e2e");
    expect(json(viaCaddy("/v1/health"))).toMatchObject({ status: "ok", checks: { database: "ok", proxy: "ok" } });
    expect(controlRoute()).toBe(`${adminNet}.3:3000`);

    // A second deployment whose container dies before it answers: it fails at the health check, and the first still serves.
    const secondDeployment = startDeployment(appId, upload(cookie, await sourceArchive(crashes)));
    expect(await finished(secondDeployment)).toBe("failed");
    expect(sql(`select failure->>'step' from deployment where id = '${secondDeployment}'`)).toBe("health_check");
    expect(statusOf(firstDeployment)).toBe("live");
    expect(docker(["ps", "-aq", "--filter", `name=nd-${secondDeployment}`]).stdout.trim()).toBe(""); // its container is gone
    const still = viaCaddy("/", { host: appHost });
    expect(still.status).toBe(200);
    expect(still.body).toContain("hello from e2e");
    expect(json(viaCaddy("/v1/health"))).toMatchObject({ status: "ok" });
  }, 900_000);

  it("still serves the dashboard and the app after the server restarts", async () => {
    expect(docker(["restart", server]).status).toBe(0);
    await until("the server to be healthy", 120, () => docker(["inspect", "-f", "{{.State.Health.Status}}", server]).stdout.trim() === "healthy");
    // The server sets Caddy's base configuration again on start-up; the installer's route and the app's route must survive that.
    await until("the proxy check to pass", 60, () => json(viaCaddy("/v1/health")).status === "ok");
    expect(controlRoute()).toBe(`${adminNet}.3:3000`);
    const app = viaCaddy("/", { host: appHost });
    expect(app.status).toBe(200);
    expect(app.body).toContain("hello from e2e");
    expect(statusOf(firstDeployment)).toBe("live");
    expect(docker(["inspect", "-f", "{{.State.Running}}", `nd-${firstDeployment}`]).stdout.trim()).toBe("true");
    // And the owner can still sign in through the public address.
    expect(post("/v1/auth/sign-in", { email: "owner@example.test", password: "correct horse battery staple" }).status).toBe(200);
  }, 300_000);

  it("saves the database before replacing the server with a different image, and keeps the newest five dumps (D12)", () => {
    // The cheapest honest trigger: another image id for the saved image name, as a rebuild from a newer checkout or a pull gives.
    const upgraded = `${id}-upgrade:1`;
    upgradeImage = upgraded;
    expect(docker(["build", "-q", "-t", upgraded, "-"], "FROM nomad-server:local\nLABEL nd.test=upgrade\n").status).toBe(0);
    const onVm = (script: string) => docker(["run", "--rm", "-v", "/tmp:/t", "alpine", "sh", "-c", script]).stdout;
    onVm(`mkdir -p /t/${id}/data/backups; for d in 1 2 3 4 5 6; do echo old > /t/${id}/data/backups/nomad-2020010$d-000000.dump; done; sed -i "s#^CAMP_IMAGE=.*#CAMP_IMAGE=${upgraded}#" /t/${id}/opt/.env`);

    const r = install([], adminNet, false); // no --build-from: it reuses the image named in the env file
    expect(r.code, r.err.slice(-1500)).toBe(0);
    expect(r.json).toMatchObject({ ok: true, changed: ["server"] });
    expect(r.err).toContain("Updating the server: nomad-server:local");
    expect(r.err).toContain(`-> ${upgraded}`);

    // Mode 700 folder, five dumps: the two oldest of the seven are gone, and the newest is the real one, mode 600.
    const listing = onVm(`stat -c '%a' /t/${id}/data/backups; stat -c '%a %n' /t/${id}/data/backups/* | sed 's#/t/${id}/data/backups/##'`).trim().split("\n");
    expect(listing[0]).toBe("700");
    const files = listing.slice(1);
    expect(files).toHaveLength(5);
    expect(files.at(-1)).toMatch(/^600 nomad-/); // the one the installer wrote (the old ones were made by this test)
    expect(files.some((f) => f.includes("nomad-20200101") || f.includes("nomad-20200102"))).toBe(false);
    const newest = files.at(-1)!.split(" ")[1]!;
    expect(newest).not.toContain("nomad-2020");
    const toc = docker(["run", "--rm", "-v", "/tmp:/t", "postgres:17.6-alpine", "pg_restore", "--list", `/t/${id}/data/backups/${newest}`]).stdout;
    expect(toc).toContain("TABLE public deployment");
    expect(docker(["inspect", "-f", "{{.Config.Image}}", server]).stdout.trim()).toBe(upgraded);
    // And a run with nothing to change dumps nothing.
    expect(install([], adminNet, false).json).toMatchObject({ ok: true, changed: [] });
    expect(onVm(`ls /t/${id}/data/backups | wc -l`).trim()).toBe("5");
  }, 600_000);

  it("reports the server container unhealthy when its database is down, and healthy again when it is back (D8)", async () => {
    const healthOf = () => docker(["inspect", "-f", "{{.State.Health.Status}}", server]).stdout.trim();
    expect(docker(["stop", postgres]).status).toBe(0);
    // The route still answers 200 ("degraded"); only a check of the body can tell, 3 failed checks 10 s apart.
    await until("the server container to be unhealthy", 120, () => healthOf() === "unhealthy");
    expect(docker(["start", postgres]).status).toBe(0);
    await until("the server container to be healthy again", 180, () => healthOf() === "healthy");
  }, 400_000);
});

/** Where Caddy sends the public address, read from Caddy's admin API from inside the server container (the only place that can). */
function controlRoute(): string {
  return inServer(`
const base = process.env.CAMP_CADDY_ADMIN_URL;
const r = await fetch(base + "/id/nd-control", { headers: { origin: new URL(base).origin, connection: "close" } });
console.log(r.ok ? (await r.json()).handle[0].upstreams[0].dial : "missing");`);
}
