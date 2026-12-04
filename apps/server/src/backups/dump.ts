import { createWriteStream } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname } from "node:path";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import * as tar from "tar";
import { docker } from "../docker/client.ts";
import { DockerError, mapDockerError } from "../docker/errors.ts";
import { ensureImagePulled } from "../docker/images.ts";
import { LABEL_MANAGED, testRunLabels } from "../docker/labels.ts";
import { LABEL_SERVICE } from "../docker/services.ts";

// Running pg_dump and pg_restore (task 6.4). Two ways, both streaming, neither reads a dump into the server's memory:
//  - the platform's own database: `docker exec pg_dump` inside its Postgres container. The server already reaches that container's database, the
//    image has the matching client, and nothing is pulled or joined to any network (the db network is internal).
//  - a Postgres service: a throwaway client container of the service's own image (so its major matches) on the service's private network.

const CLIENT_MEMORY = 256 * 1024 * 1024;
/** pg_restore waits this long for a lock before giving up (the whole restore is one transaction, so nothing is left half done). */
export const RESTORE_LOCK_TIMEOUT = "30s";

/** A Writable that keeps only the last 2000 characters: the end of a tool's stderr is where the reason is. */
function tailSink(): { stream: Writable; text: () => string } {
  let text = "";
  return { stream: new Writable({ write(chunk: Buffer, _e, cb) { text = (text + chunk.toString("utf8")).slice(-2000); cb(); } }), text: () => text.trim() };
}

/** Splits Docker's framed stdout/stderr: stdout to `file` (mode 600) or discarded, stderr to a tail. Resolves with the stderr tail when the stream ends. */
async function collect(stream: NodeJS.ReadableStream, file?: string): Promise<string> {
  const err = tailSink();
  const out = file ? createWriteStream(file, { mode: 0o600 }) : tailSink().stream;
  docker().modem.demuxStream(stream, out, err.stream);
  await new Promise<void>((resolve, reject) => { stream.once("end", resolve); stream.once("close", resolve); stream.once("error", reject); });
  out.end();
  await finished(out);
  return err.text();
}

const failure = (tool: string, code: number, stderr: string, secret?: string): Error =>
  new Error(`${tool} failed (exit ${code})${stderr ? `: ${(secret ? stderr.split(secret).join("***") : stderr).replace(/\s+/g, " ").slice(-300)}` : "."}`);

export interface PlatformDb { user: string; password: string; database: string; host: string; port: number }

export const parseDatabaseUrl = (url: string): PlatformDb => {
  const u = new URL(url);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.slice(1)), host: u.hostname, port: Number(u.port) || 5432 };
};

const isLocal = (host: string): boolean => ["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"].includes(host);

/**
 * The container the platform's database runs in: the one answering to the URL's host name on some network (in the installed stack: `postgres` on the db
 * network), or by its address, or, when the server runs on the host beside it (a developer machine, the tests), the one that publishes the URL's port.
 */
export async function findPlatformContainer(db: PlatformDb): Promise<string> {
  const d = docker();
  try {
    const list = await d.listContainers({ filters: { status: ["running"] } });
    // The networks of the container this server runs in (its host name is the container's id); null when it does not run in one.
    const mine = isLocal(db.host) ? null : await d.getContainer(hostname()).inspect().then((me) => new Set(Object.values(me.NetworkSettings.Networks ?? {}).map((n) => n.NetworkID)), () => null);
    for (const c of list) {
      if (c.Labels?.[LABEL_SERVICE] || !/postgres/i.test(c.Image)) continue; // a data service is not the platform's
      if (isLocal(db.host)) {
        if (c.Ports?.some((p) => p.PublicPort === db.port)) return c.Id;
        continue;
      }
      const info = await d.getContainer(c.Id).inspect();
      for (const n of Object.values(info.NetworkSettings.Networks ?? {})) {
        // Only a network this server is on: another install's Postgres on the same daemon answers to the same alias on its own network (found by e2e/phase-6.test.ts).
        if (mine && !mine.has(n.NetworkID)) continue;
        if (n.Aliases?.includes(db.host) || n.IPAddress === db.host) return c.Id;
      }
    }
  } catch (err) {
    throw mapDockerError(err, "the platform database's container");
  }
  throw new DockerError("container_not_found", `The platform's database (${db.host}:${db.port}) is not in a Docker container this server can see, so it cannot be dumped.`);
}

/** `pg_dump -Fc -Z zstd:3` of the platform's database into `file`, run inside its own container. */
export async function dumpPlatform(db: PlatformDb, file: string): Promise<void> {
  try {
    const container = docker().getContainer(await findPlatformContainer(db));
    // The image's own socket rule is `trust`; the password is set anyway for an installation that changed it.
    const exec = await container.exec({ Cmd: ["pg_dump", "-Fc", "-Z", "zstd:3", "-U", db.user, "-d", db.database], Env: [`PGPASSWORD=${db.password}`], AttachStdout: true, AttachStderr: true });
    const stderr = await collect(await exec.start({ Detach: false, Tty: false }), file);
    const { ExitCode } = await exec.inspect();
    if (ExitCode !== 0) throw failure("pg_dump", ExitCode ?? -1, stderr, db.password);
  } catch (err) {
    throw err instanceof DockerError || err instanceof Error && /^pg_dump/.test(err.message) ? err : mapDockerError(err, "the platform database's container");
  }
}

/**
 * Puts a dump back into the platform's own database, inside its container: `pg_restore --clean --if-exists --no-owner --single-transaction` (the same
 * rules as a service: one transaction, so a failure changes nothing). The server must not be serving meanwhile (the whole-server restore sees to it).
 */
export async function restorePlatform(db: PlatformDb, file: string): Promise<void> {
  try {
    const container = docker().getContainer(await findPlatformContainer(db));
    await container.putArchive(Readable.from(tar.create({ cwd: dirname(file), portable: true }, [basename(file)])) as NodeJS.ReadableStream, { path: "/tmp" });
    const exec = await container.exec({
      Cmd: ["pg_restore", "--clean", "--if-exists", "--no-owner", "--single-transaction", "-U", db.user, "-d", db.database, `/tmp/${basename(file)}`],
      Env: [`PGPASSWORD=${db.password}`, `PGOPTIONS=-c lock_timeout=${RESTORE_LOCK_TIMEOUT}`], AttachStdout: true, AttachStderr: true,
    });
    const stderr = await collect(await exec.start({ Detach: false, Tty: false }));
    const { ExitCode } = await exec.inspect();
    const rm = await container.exec({ Cmd: ["rm", "-f", `/tmp/${basename(file)}`] });
    await rm.start({ Detach: true });
    if (ExitCode !== 0) throw failure("pg_restore", ExitCode ?? -1, stderr, db.password);
  } catch (err) {
    throw err instanceof DockerError || err instanceof Error && /^pg_restore/.test(err.message) ? err : mapDockerError(err, "the platform database's container");
  }
}

export interface ServiceConn { image: string; network: string; host: string; user: string; password: string; database: string }

/** Runs `cmd` in a throwaway container of `o.image` on `o.network`; stdout goes to `outFile` when given. `upload` is copied into /tmp first. */
async function runClient(o: ServiceConn & { cmd: string[]; env?: Record<string, string>; outFile?: string; upload?: string; signal?: AbortSignal }): Promise<void> {
  await ensureImagePulled(o.image);
  const d = docker();
  const env = { PGPASSWORD: o.password, ...o.env };
  const c = await d.createContainer({
    Image: o.image, Entrypoint: [o.cmd[0]!], Cmd: o.cmd.slice(1), Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
    HostConfig: { NetworkMode: o.network, Memory: CLIENT_MEMORY, MemorySwap: CLIENT_MEMORY, PidsLimit: 128, SecurityOpt: ["no-new-privileges"] },
  });
  const stop = () => void c.kill().catch(() => undefined);
  o.signal?.addEventListener("abort", stop, { once: true });
  try {
    if (o.upload) await c.putArchive(Readable.from(tar.create({ cwd: dirname(o.upload), portable: true }, [basename(o.upload)])) as NodeJS.ReadableStream, { path: "/tmp" }); // streamed: a dump may be gigabytes
    const stream = await c.attach({ stream: true, stdout: true, stderr: true });
    await c.start();
    const stderr = await collect(stream, o.outFile);
    const { StatusCode } = await c.wait() as { StatusCode: number };
    if (o.signal?.aborted) throw new Error("The server stopped while this was running.");
    if (StatusCode !== 0) throw failure(basename(o.cmd[0]!), StatusCode, stderr, o.password);
  } catch (err) {
    throw err instanceof Error && !(err as { statusCode?: number }).statusCode ? err : mapDockerError(err, `a ${basename(o.cmd[0]!)} container`);
  } finally {
    o.signal?.removeEventListener("abort", stop);
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}

const connArgs = (o: ServiceConn) => ["-h", o.host, "-U", o.user, "-d", o.database];

/** `pg_dump -Fc -Z zstd:3` of a service's database into `file`. */
export const dumpService = (o: ServiceConn, file: string, signal?: AbortSignal): Promise<void> =>
  runClient({ ...o, cmd: ["pg_dump", "-Fc", "-Z", "zstd:3", ...connArgs(o)], outFile: file, ...(signal ? { signal } : {}) });

/**
 * Puts a dump back into a service's database: `pg_restore --clean --if-exists --no-owner --single-transaction`. Objects the dump has replace those of
 * the same name; one transaction, so a failure changes nothing. The dump is copied into the client container, which needs no mount of the server's folders.
 */
export const restoreService = (o: ServiceConn, file: string, signal?: AbortSignal): Promise<void> =>
  runClient({ ...o, cmd: ["pg_restore", "--clean", "--if-exists", "--no-owner", "--single-transaction", ...connArgs(o), `/tmp/${basename(file)}`], upload: file, env: { PGOPTIONS: `-c lock_timeout=${RESTORE_LOCK_TIMEOUT}` }, ...(signal ? { signal } : {}) });
