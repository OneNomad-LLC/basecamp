import type { Readable } from "node:stream";
import * as tar from "tar";
import { docker } from "./client.ts";
import { DockerError, isNotFound, mapDockerError } from "./errors.ts";
import { ensureImagePulled } from "./images.ts";
import { LABEL_MANAGED, testRunLabels } from "./labels.ts";
import { ensureNetwork } from "./networks.ts";
import { LOG_ROTATION, removeContainer } from "./containers.ts";
import { HELPER_IMAGE, LABEL_VOLUME_KIND, removeVolume } from "./volumes.ts";

// The Docker side of the server's object storage (task 6.5): one Garage container for every bucket, with a metadata volume and a data volume.
// Nothing here knows what a bucket is: `buckets/garage.ts` writes the config, talks to Garage's admin API and decides when this runs.

/** Pinned by tag and digest: a moved tag cannot change what runs. The image is built `FROM scratch`: it has `/garage` and nothing else, so no shell and no shell health check. */
export const GARAGE_IMAGE = "dxflrs/garage:v2.6.0@sha256:4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013";
export const LABEL_GARAGE = "dev.nomad-deploy.garage";
export const GARAGE_VOLUME_KIND = "garage-data";
export const GARAGE_S3_PORT = 3900;
export const GARAGE_WEB_PORT = 3902;
export const GARAGE_ADMIN_PORT = 3903;
export const GARAGE_MEMORY_BYTES = 256 * 1024 * 1024;
const CONFIG_PATH = "/etc/garage.toml";

/**
 * The names of Garage's objects. A server has one Garage; `suffix` exists so that a test can run its own beside another test's (or a real one) and never touch it.
 */
export const garageNames = (suffix = "") => {
  const s = suffix ? `-${suffix}` : "";
  return { container: `nd-garage${s}`, meta: `nomad-garage-meta${s}`, data: `nomad-garage-data${s}` };
};

/** Both volumes, labelled as ours. Existing ones are left as they are. */
export async function ensureGarageVolumes(suffix?: string): Promise<void> {
  const names = garageNames(suffix);
  try {
    for (const [name, what] of [[names.meta, "meta"], [names.data, "data"]] as const) {
      await docker().createVolume({ Name: name, Labels: { [LABEL_MANAGED]: "true", [LABEL_GARAGE]: suffix || "default", [LABEL_VOLUME_KIND]: GARAGE_VOLUME_KIND, "dev.nomad-deploy.garage-part": what, ...testRunLabels() } });
    }
  } catch (err) {
    throw mapDockerError(err, "the storage volumes");
  }
}

export interface RunGarageOptions {
  suffix?: string;
  /** The network Caddy and the server are on: the S3 and web ports are reached by name on it. */
  network: string;
  /** The complete `garage.toml`. */
  config: string;
  /** Also publish the admin and S3 ports on 127.0.0.1 (random host ports), for a server that is not on the apps network (Docker Desktop). Never on every interface. */
  publishToLoopback: boolean;
}

/**
 * (Re)creates the container from `options`; the volumes are kept (or made), so the data survives. The ports are on the apps network only and are
 * published on no interface of the host, except 127.0.0.1 when asked. Returns once it is started; it is serving when the admin API answers.
 */
export async function runGarageContainer(o: RunGarageOptions): Promise<void> {
  const names = garageNames(o.suffix);
  const d = docker();
  let created: string | undefined;
  try {
    await ensureImagePulled(GARAGE_IMAGE);
    await removeContainer(names.container, { force: true });
    await ensureNetwork(o.network);
    await ensureGarageVolumes(o.suffix);
    const ports = [GARAGE_S3_PORT, GARAGE_ADMIN_PORT];
    const c = await d.createContainer({
      name: names.container, Image: GARAGE_IMAGE,
      Cmd: ["/garage", "server"],
      Labels: { [LABEL_MANAGED]: "true", [LABEL_GARAGE]: o.suffix || "default", ...testRunLabels() },
      ExposedPorts: Object.fromEntries([GARAGE_S3_PORT, GARAGE_WEB_PORT, GARAGE_ADMIN_PORT].map((p) => [`${p}/tcp`, {}])),
      HostConfig: {
        NetworkMode: o.network,
        Privileged: false, SecurityOpt: ["no-new-privileges"], PidsLimit: 512,
        Binds: [`${names.meta}:/var/lib/garage/meta`, `${names.data}:/var/lib/garage/data`],
        LogConfig: { Type: LOG_ROTATION.Type, Config: { ...LOG_ROTATION.Config } },
        RestartPolicy: { Name: "unless-stopped" },
        Memory: GARAGE_MEMORY_BYTES, MemorySwap: GARAGE_MEMORY_BYTES,
        ...(o.publishToLoopback ? { PortBindings: Object.fromEntries(ports.map((p) => [`${p}/tcp`, [{ HostIp: "127.0.0.1", HostPort: "" }]])) } : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [o.network]: { Aliases: [names.container] } } },
    });
    created = c.id;
    // The config goes in as a file of the created container: no host path, no volume of its own, nothing left behind when the container goes.
    await c.putArchive(tarOf([{ name: "etc/garage.toml", body: Buffer.from(o.config, "utf8"), mode: 0o600 }]), { path: "/" });
    await c.start();
  } catch (err) {
    if (created) await removeContainer(created, { force: true }).catch(() => undefined);
    throw mapDockerError(err, `Garage container "${names.container}"`);
  }
}

/** A tar of in-memory files (ustar, names under 100 characters), for putArchive. */
function tarOf(files: { name: string; body: Buffer; mode: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const f of files) {
    const h = Buffer.alloc(512);
    h.write(f.name, 0, "utf8");
    h.write(f.mode.toString(8).padStart(7, "0"), 100); h.write("0000000", 108); h.write("0000000", 116);
    h.write(f.body.length.toString(8).padStart(11, "0"), 124); h.write("00000000000", 136);
    h.write("        ", 148); h.write("0", 156); h.write("ustar", 257); h.write("00", 263);
    h.write(h.reduce((n, c) => n + c, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, f.body, Buffer.alloc((512 - (f.body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export interface GarageAddress { adminUrl: string; s3Url: string }

/**
 * Where this server reaches Garage's admin API and S3 port. "internal": the container's address on `network` (the server is on that network, or on Linux).
 * "published": the loopback ports Docker chose (the server is outside Docker). Undefined: there is no running Garage.
 */
export async function garageAddress(suffix: string | undefined, network: string, reach: "internal" | "published"): Promise<GarageAddress | undefined> {
  try {
    const i = await docker().getContainer(garageNames(suffix).container).inspect();
    if (!i.State.Running) return undefined;
    if (reach === "published") {
      const port = (p: number) => i.NetworkSettings.Ports?.[`${p}/tcp`]?.[0]?.HostPort;
      const [a, s] = [port(GARAGE_ADMIN_PORT), port(GARAGE_S3_PORT)];
      return a && s ? { adminUrl: `http://127.0.0.1:${a}`, s3Url: `http://127.0.0.1:${s}` } : undefined;
    }
    const ip = i.NetworkSettings.Networks?.[network]?.IPAddress;
    return ip ? { adminUrl: `http://${ip}:${GARAGE_ADMIN_PORT}`, s3Url: `http://${ip}:${GARAGE_S3_PORT}` } : undefined;
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `Garage container "${garageNames(suffix).container}"`);
  }
}

/** Whether Garage's container exists, and whether it is running. */
export async function garageState(suffix?: string): Promise<{ running: boolean; image: string } | undefined> {
  try {
    const i = await docker().getContainer(garageNames(suffix).container).inspect();
    return { running: i.State.Running, image: i.Config.Image };
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `Garage container "${garageNames(suffix).container}"`);
  }
}

/** Starts a Garage container that exists but is stopped. */
export async function startGarage(suffix?: string): Promise<void> {
  try { await docker().getContainer(garageNames(suffix).container).start(); } catch (err) { if ((err as { statusCode?: number }).statusCode !== 304) throw mapDockerError(err, "the Garage container"); }
}

/** The last lines Garage wrote, for the reason a failed start gives. */
export async function garageLogTail(suffix?: string, lines = 8): Promise<string> {
  try {
    const out = await docker().getContainer(garageNames(suffix).container).logs({ stdout: true, stderr: true, tail: lines }) as unknown as Buffer;
    return [...out.toString("utf8")].filter((c) => c >= " " || c === "\n").join("").trim();
  } catch {
    return "";
  }
}

/** Runs `/garage <args>` in the running container (the image has no shell) and returns what it printed and its exit code. */
export async function garageExec(suffix: string | undefined, args: string[]): Promise<{ code: number; out: string }> {
  try {
    const exec = await docker().getContainer(garageNames(suffix).container).exec({ Cmd: ["/garage", ...args], AttachStdout: true, AttachStderr: true, Tty: true });
    const stream = await exec.start({ hijack: true, stdin: false, Tty: true });
    let out = "";
    stream.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    await new Promise<void>((resolve, reject) => { stream.once("end", resolve); stream.once("error", reject); });
    const { ExitCode } = await exec.inspect();
    return { code: ExitCode ?? -1, out: out.replace(/\r/g, "").trim() };
  } catch (err) {
    throw mapDockerError(err, "the Garage container");
  }
}

/** Removes the container, then both volumes (every object). Each step treats "already gone" as done. */
export async function removeGarageObjects(suffix?: string, o: { keepVolumes?: boolean } = {}): Promise<void> {
  const names = garageNames(suffix);
  await removeContainer(names.container, { force: true });
  if (!o.keepVolumes) { await removeVolume(names.meta); await removeVolume(names.data); }
}

// ---- helper container over the two volumes, for backup and restore ----------------------------------------------------------------------------

/**
 * A created (never started) busybox with the metadata volume at /meta and the data volume at /data, no network: its files are read and written through
 * Docker's archive calls, which work on a stopped container's volumes. `script`, if given, is its command, run by `runHelper`.
 */
async function helperWithVolumes(suffix: string | undefined, script?: string) {
  const names = garageNames(suffix);
  await ensureImagePulled(HELPER_IMAGE);
  return docker().createContainer({
    Image: HELPER_IMAGE, User: "0", Entrypoint: ["sh", "-c"], Cmd: [script ?? "true"], Tty: true,
    Labels: { [LABEL_MANAGED]: "true", ...testRunLabels() },
    HostConfig: { NetworkMode: "none", Binds: [`${names.meta}:/meta`, `${names.data}:/data`], Memory: 128 * 1024 * 1024, MemorySwap: 128 * 1024 * 1024, PidsLimit: 64, SecurityOpt: ["no-new-privileges"] },
  });
}

/** Runs a shell script as root with /meta and /data mounted, and returns its output. Non-zero exit throws. */
export async function runGarageHelper(suffix: string | undefined, script: string): Promise<string> {
  const c = await helperWithVolumes(suffix, script);
  try {
    await c.start();
    const { StatusCode } = await c.wait() as { StatusCode: number };
    const out = (await c.logs({ stdout: true, stderr: true })).toString("utf8").replace(/\r\n/g, "\n").trim();
    if (StatusCode !== 0) throw new DockerError("docker_error", `The storage helper exited with ${StatusCode}: ${out.slice(-300)}`);
    return out;
  } catch (err) {
    throw mapDockerError(err, "the storage helper");
  } finally {
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}

/** Streams each path (in the helper's view: `/meta/...` or `/data/...`) as a tar, one stream per path, then removes the helper. */
export async function readFromGarageVolumes<T>(suffix: string | undefined, use: (read: (path: string) => Promise<Readable>) => Promise<T>): Promise<T> {
  const c = await helperWithVolumes(suffix);
  try {
    return await use(async (path) => (await c.getArchive({ path })) as unknown as Readable);
  } catch (err) {
    throw mapDockerError(err, "the storage helper");
  } finally {
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}

/** Replaces the contents of both volumes with the tar made from `dir` (its `meta/` and `data/` folders). The volumes are emptied first. */
export async function writeToGarageVolumes(suffix: string | undefined, dir: string): Promise<void> {
  await ensureGarageVolumes(suffix);
  await runGarageHelper(suffix, "rm -rf /meta/* /meta/.[!.]* /data/* /data/.[!.]* ; true");
  const c = await helperWithVolumes(suffix);
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of tar.create({ cwd: dir, portable: true }, ["meta", "data"])) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    await c.putArchive(body, { path: "/" });
  } catch (err) {
    throw mapDockerError(err, "the storage helper");
  } finally {
    await c.remove({ force: true, v: true }).catch(() => undefined);
  }
}

