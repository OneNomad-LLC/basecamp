import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { randomBytes } from "node:crypto";
import * as tar from "tar";
import { docker } from "../docker/client.ts";
import { type DockerError, mapDockerError } from "../docker/errors.ts";
import { buildImage, inspectImage, removeImage } from "../docker/images.ts";
import { type Owner, ownerLabels } from "../docker/labels.ts";
import { removeContainer } from "../docker/containers.ts";
import { ensureNetwork } from "../docker/networks.ts";
import { lineSplitter } from "../docker/lines.ts";
import { buildCacheVolume } from "../docker/volumes.ts";
import { dockerignore } from "./dockerignore.ts";

// The automatic builder is Railpack, run as a pinned binary inside a pinned rootless BuildKit image.
// The whole build (BuildKit and every build step it starts) lives in one container, so that container's
// CPU and memory limits cap the build. It is not privileged and has no Docker socket.
export const RAILPACK_VERSION = "0.45.0";
export const BUILDKIT_IMAGE = "moby/buildkit:v0.34.2-rootless";
const FRONTEND_IMAGE = `ghcr.io/railwayapp/railpack-frontend:v${RAILPACK_VERSION}`;
export const BUILDER_TAG = `nomad-builder:railpack-${RAILPACK_VERSION}-buildkit-0.34.2`;
const BUILDER_OWNER: Owner = { appId: "nomad-builder" };

/** The most one app's BuildKit cache keeps, in MB (CAMP_BUILD_CACHE_GB, default 3 GB). Unset or not a positive number: the default. */
export function buildCacheKeepMb(raw: string | undefined = process.env.CAMP_BUILD_CACHE_GB): number {
  const gb = Number(raw?.trim());
  return Math.round((gb > 0 ? gb : 3) * 1000);
}

// sha256 of the release archives, from the release's checksums.txt.
const BUILDER_DOCKERFILE = `FROM ${BUILDKIT_IMAGE}
USER root
RUN set -eux; \\
  if [ "$(uname -m)" = aarch64 ]; then A=arm64; S=83648f113ad80d698c2074adbd3bc1766e5482f1a0ce95bb9b0ea5a54d56aa4d; \\
  else A=x86_64; S=532518acd96b20b2589c91f64e55864a2db1920731b92baa78db3f23e5055fa2; fi; \\
  wget -q -O /tmp/rp.tgz "https://github.com/railwayapp/railpack/releases/download/v${RAILPACK_VERSION}/railpack-v${RAILPACK_VERSION}-$A-unknown-linux-musl.tar.gz"; \\
  echo "$S  /tmp/rp.tgz" | sha256sum -c -; \\
  tar -xzf /tmp/rp.tgz -C /usr/local/bin railpack; rm /tmp/rp.tgz
USER 1000:1000
`;

// Runs inside the builder container. Progress goes to stderr (shown in the build log);
// stdout carries only the finished image tarball. "==> " lines mark the steps.
const SCRIPT = `set -eu
echo "==> start builder" >&2
# Reserved,Free,Maximum in MB: BuildKit's own default keeps about a tenth of the disk, per app.
rootlesskit buildkitd --oci-worker-no-process-sandbox --oci-worker-gc-keepstorage="$ND_CACHE_KEEP_MB,0,$ND_CACHE_KEEP_MB" >/tmp/buildkitd.log 2>&1 &
i=0
until buildctl debug workers >/dev/null 2>&1; do
  i=$((i+1))
  if [ "$i" -gt 240 ]; then echo "BuildKit did not start" >&2; tail -n 20 /tmp/buildkitd.log >&2; exit 70; fi
  sleep 0.25
done
echo "==> analyse" >&2
mkdir -p /tmp/plan
NAMES="RAILPACK_INSTALL_CMD RAILPACK_BUILD_CMD RAILPACK_START_CMD"
# The app's environment variables arrive as NDV_<name> (a name like PATH must not change this container); their names are in ND_BUILD_VARS.
VARS="\${ND_BUILD_VARS:-}"
set --
for v in $NAMES; do
  eval "val=\\\${$v:-}"
  [ -z "$val" ] || set -- "$@" --env "$v=$val"
done
for v in $VARS; do
  eval "val=\\\${NDV_$v}"
  set -- "$@" --env "$v=$val"
done
railpack prepare /src --plan-out /tmp/plan/railpack-plan.json --info-out /tmp/plan/info.json "$@" >&2
# Railpack reads the user's commands as build secrets; the hash makes a changed command invalidate cached layers.
set --
for v in $NAMES; do
  eval "val=\\\${$v:-}"
  [ -z "$val" ] || set -- "$@" --secret "id=$v,env=$v"
done
for v in $VARS; do
  set -- "$@" --secret "id=$v,env=NDV_$v"
done
# ND_ENV_HASH is the variable set's keyed hash, never a plain hash of the values: this line can reach the build log.
HASH=$(printf '%s|%s|%s|%s' "\${RAILPACK_INSTALL_CMD:-}" "\${RAILPACK_BUILD_CMD:-}" "\${RAILPACK_START_CMD:-}" "\${ND_ENV_HASH:-}" | sha256sum | cut -d' ' -f1)
echo "==> build" >&2
rc=0
buildctl build --frontend gateway.v0 \\
  --opt source=${FRONTEND_IMAGE} \\
  --opt "build-arg:secrets-hash=$HASH" \\
  --local context=/src --local dockerfile=/tmp/plan --opt filename=railpack-plan.json \\
  --progress plain "$@" \\
  --output type=docker,name=nomad-build:$OUT_TAG || rc=$?
# BuildKit trims its cache a second after a build, and this container is gone by then: trim it here. Not on stdout, which is the image.
buildctl prune --all --keep-storage "$ND_CACHE_KEEP_MB" >/dev/null 2>/tmp/prune.log || { echo "The build cache could not be trimmed; the next build tries again." >&2; tail -n 5 /tmp/prune.log >&2; }
exit "$rc"
`;

/** BuildKit runs every build step as a process in this one container, and compilers start many. */
export const BUILDER_PIDS_LIMIT = 4096;

/**
 * What the builder container is allowed (task 1.52; the reasoning is in docs/builder-confinement.md).
 *  - seccomp: Docker's default profile plus the few calls rootless BuildKit needs (builder-seccomp.json). Not "unconfined".
 *  - AppArmor: the installer loads a profile for the builder (install/builder.apparmor) and names it in
 *    CAMP_BUILDER_APPARMOR. Unset (a host without AppArmor, a developer machine): Docker's own default applies.
 *  - network: its own bridge, so a build step cannot reach the platform's containers (database, this server, Caddy's
 *    admin address). The installer also adds firewall rules for that bridge that block the cloud metadata address and
 *    the host's own ports (install/install.sh, "builder firewall"); no Docker network option does either.
 * Not privileged, no Docker socket, no host mounts.
 * Dockerfile builds (`buildImage` in docker/images.ts) run in the Docker daemon itself, not in this container: they get a
 * CPU, memory and time limit, but no process limit and no network separation from the host.
 */
export const DEFAULT_BUILDER_NETWORK = "nomad-build";

/** The bridge's interface name on the host. The installer uses the same rule, so its firewall rules name an interface that exists. */
export function builderBridgeName(network: string): string {
  return `bb-${network.slice(0, 12)}`;
}

export interface BuilderConfinement {
  /** The seccomp profile body (JSON text): the Docker API takes the profile itself, not a path. */
  seccomp: string;
  network: string;
  /** Name of an AppArmor profile already loaded on the host. Undefined: Docker's default. */
  apparmor?: string | undefined;
}

let seccompText: Promise<string> | undefined;
/** builder-seccomp.json, read once and compacted. */
export function builderSeccomp(): Promise<string> {
  seccompText ??= readFile(new URL("./builder-seccomp.json", import.meta.url), "utf8").then((t) => JSON.stringify(JSON.parse(t)));
  return seccompText;
}

export async function builderConfinement(): Promise<BuilderConfinement> {
  return {
    seccomp: await builderSeccomp(),
    network: process.env.CAMP_BUILDER_NETWORK || DEFAULT_BUILDER_NETWORK,
    apparmor: process.env.CAMP_BUILDER_APPARMOR || undefined,
  };
}

export function builderHostConfig(limits: BuildLimits, cacheVolume: string, confinement: BuilderConfinement) {
  return {
    Memory: limits.memoryBytes,
    MemorySwap: limits.memoryBytes,
    NanoCpus: Math.round(limits.cpus * 1e9),
    PidsLimit: BUILDER_PIDS_LIMIT,
    SecurityOpt: [`seccomp=${confinement.seccomp}`, ...(confinement.apparmor ? [`apparmor=${confinement.apparmor}`] : [])],
    NetworkMode: confinement.network,
    Privileged: false,
    // Build cache (layers, pulled base images) survives between builds of the same app.
    Binds: [`${cacheVolume}:/home/user/.local/share/buildkit`],
  };
}

export interface BuildLimits {
  /** CPU cap in cores. */
  cpus: number;
  /** Hard memory cap in bytes (swap disabled). */
  memoryBytes: number;
}

/** The image the builder produces is written to the server's disk before it is loaded. Larger than this, the build is stopped. */
export const MAX_IMAGE_TAR_BYTES = 8 * 1024 ** 3;

export interface RailpackBuildOptions {
  /** Tests only: replaces MAX_IMAGE_TAR_BYTES. */
  maxImageBytes?: number;
  contextDir: string;
  tag: string;
  owner: Owner;
  limits: BuildLimits;
  commands: { install?: string | null; build?: string | null; start?: string | null };
  /**
   * The app's environment variables, secrets included, as the build environment (task 2.3). A secret is visible to every build step
   * and ends up in the image if the app's build copies it into a layer (writes it to a file, bakes it into a bundle): the same as on Vercel.
   * `hash` is the set's keyed hash (envVarsFor): a changed variable then invalidates cached layers.
   */
  env?: { vars: Record<string, string>; hash: string };
  onOutput?: (line: string) => void;
  signal?: AbortSignal;
  /**
   * Named Docker volume that holds BuildKit's cache. Default `nomad-buildcache-<appId>`.
   * Two builds must not share one volume at the same time: the build queue runs one build per app.
   */
  cacheVolume?: string;
}

/** Thrown by runRailpack with the step that failed and the last output lines. */
export class RailpackFailure extends Error {
  step: string;
  logTail: string[];
  constructor(step: string, message: string, logTail: string[], cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "RailpackFailure";
    this.step = step;
    this.logTail = logTail;
  }
}

let preparing: Promise<void> | undefined;

/** Two first builds at once share one preparation of the builder image instead of building it twice. */
export function ensureBuilderImage(onOutput?: (line: string) => void): Promise<void> {
  preparing ??= prepareBuilderImage(onOutput).finally(() => { preparing = undefined; });
  return preparing;
}

async function prepareBuilderImage(onOutput?: (line: string) => void): Promise<void> {
  if (await inspectImage(BUILDER_TAG)) return;
  onOutput?.(`Preparing the automatic builder (Railpack ${RAILPACK_VERSION}), first use only.`);
  const dir = await mkdtemp(join(tmpdir(), "nd-builder-"));
  try {
    await writeFile(join(dir, "Dockerfile"), BUILDER_DOCKERFILE);
    await buildImage({ contextDir: dir, tag: BUILDER_TAG, owner: BUILDER_OWNER });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Pack the build directory for the builder at /src, leaving out .git and what .dockerignore excludes. */
export async function packContext(dir: string): Promise<Readable> {
  const text = await readFile(join(dir, ".dockerignore"), "utf8").catch(() => "");
  const ignored = dockerignore(`.git\n${text}`);
  const stream = tar.create(
    {
      cwd: dir,
      prefix: "src",
      portable: true,
      filter: (path) => {
        const rel = path.split(sep).join("/").replace(/^(\.\/)+/, "").replace(/^src\//, "");
        return !rel || rel === "." || !ignored(rel);
      },
    },
    (await readdir(dir)).map((n) => `./${n}`), // "./" in front: `tar` reads a name that starts with "@" as an archive to copy the entries of
  );
  return Readable.fromWeb(stream as import("node:stream/web").ReadableStream<Uint8Array>);
}

/**
 * Build an image with Railpack in a CPU- and memory-limited builder container.
 * Resolves with the image id. Throws RailpackFailure (step and log tail) on a failed build,
 * or a DockerError if Docker itself failed.
 */
export async function runRailpack(options: RailpackBuildOptions): Promise<string> {
  const { contextDir, tag, owner, limits, commands, onOutput, signal } = options;
  const envVars = options.env?.vars ?? {};
  const d = docker();
  const cacheVolume = options.cacheVolume ?? buildCacheVolume(owner.appId);
  const tail: string[] = [];
  let step = "start builder";
  let vertexNames = new Map<string, string>();
  let failedVertex: string | undefined;

  const onLine = (line: string) => {
    tail.push(line);
    if (tail.length > 60) tail.shift();
    const marker = /^==> (.+)$/.exec(line);
    if (marker?.[1]) step = marker[1];
    // A BuildKit step announces itself with "#N <name>"; later lines are "#N 0.1 output", "#N DONE", "#N ERROR" ...
    const vertex = /^#(\d+) (?!\d+\.\d+ |DONE|ERROR|CANCELED|CACHED|\.\.\.)(\S.*)$/.exec(line);
    if (vertex?.[1] && vertex[2] && !vertexNames.has(vertex[1])) vertexNames.set(vertex[1], vertex[2]);
    const err = /^#(\d+) ERROR/.exec(line);
    if (err?.[1] && !failedVertex) failedVertex = `${step}: ${vertexNames.get(err[1]) ?? "unknown step"}`;
    onOutput?.(line);
  };

  let workDir: string | undefined;
  let containerId: string | undefined;
  try {
    try {
      await ensureBuilderImage(onOutput);
    } catch (err) {
      throw new RailpackFailure("prepare builder", "Could not prepare the automatic builder image.", tail, err);
    }
    workDir = await mkdtemp(join(tmpdir(), "nd-image-"));
    const imageTar = join(workDir, "image.tar");

    // Its own tag: two builds run at once, and a shared name would let one load, find or remove the other's image.
    const outTag = `out-${randomBytes(6).toString("hex")}`;
    const confinement = await builderConfinement();
    await ensureNetwork(confinement.network, { bridgeName: builderBridgeName(confinement.network) });
    const container = await d.createContainer({
      Image: BUILDER_TAG,
      name: `nd-builder-${randomBytes(6).toString("hex")}`,
      Entrypoint: ["sh", "-c", SCRIPT],
      Env: [
        `OUT_TAG=${outTag}`,
        `ND_CACHE_KEEP_MB=${buildCacheKeepMb()}`,
        ...(options.env && Object.keys(envVars).length
          ? [`ND_BUILD_VARS=${Object.keys(envVars).join(" ")}`, `ND_ENV_HASH=${options.env.hash}`, ...Object.entries(envVars).map(([k, v]) => `NDV_${k}=${v}`)]
          : []),
        ...(commands.install ? [`RAILPACK_INSTALL_CMD=${commands.install}`] : []),
        ...(commands.build ? [`RAILPACK_BUILD_CMD=${commands.build}`] : []),
        ...(commands.start ? [`RAILPACK_START_CMD=${commands.start}`] : []),
      ],
      Labels: ownerLabels(owner, { "dev.nomad-deploy.role": "builder" }),
      HostConfig: builderHostConfig(limits, cacheVolume, confinement),
      AttachStdout: true,
      AttachStderr: true,
    });
    containerId = container.id;

    await container.putArchive(await packContext(contextDir), { path: "/" });

    const attached = await container.attach({ stream: true, stdout: true, stderr: true });
    const file = createWriteStream(imageTar);
    const cap = options.maxImageBytes ?? MAX_IMAGE_TAR_BYTES;
    let written = 0;
    let tooBig = false;
    // The builder's stdout is the image: bytes past the cap are dropped and the builder is stopped.
    const out = new Writable({
      write(chunk: Buffer, _encoding, done) {
        written += chunk.length;
        if (written <= cap) return void file.write(chunk, done);
        if (!tooBig) {
          tooBig = true;
          void container.kill().catch(() => undefined);
        }
        done();
      },
      final(done) { file.end(done); },
    });
    const err = new PassThrough();
    const splitter = lineSplitter(onLine);
    err.on("data", (c: Buffer) => splitter.write(c));
    d.modem.demuxStream(attached, out, err);
    const streamsDone = new Promise<void>((resolve) => attached.once("end", () => resolve()));
    await container.start();

    const onAbort = () => void container.kill().catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let exit: { StatusCode: number };
    try {
      exit = (await container.wait()) as { StatusCode: number };
      await streamsDone;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    splitter.flush();
    out.end();
    await new Promise<void>((r) => out.once("close", () => r()));

    if (tooBig) throw new RailpackFailure("image size", `The built image is larger than ${Math.round(cap / 1024 ** 3)} GB, which is more than the server will unpack.`, tail);
    if (signal?.aborted) throw new RailpackFailure(step, "The build was cancelled.", tail);
    if (exit.StatusCode !== 0) {
      const info = await container.inspect();
      const message = info.State.OOMKilled
        ? `The build ran out of memory (limit ${Math.round(limits.memoryBytes / 1024 / 1024)} MB).`
        : `The automatic builder failed during "${failedVertex ?? step}" (exit code ${exit.StatusCode}).`;
      throw new RailpackFailure(info.State.OOMKilled ? "out of memory" : (failedVertex ?? step), message, tail);
    }

    step = "load image";
    const loaded = await d.loadImage(createReadStream(imageTar), { quiet: true });
    await new Promise<void>((resolve, reject) => {
      d.modem.followProgress(loaded, (e: Error | null) => (e ? reject(e) : resolve()));
    });
    // The tarball carries no labels: commit once to add ours and the final tag.
    const tmpImage = (await d.listImages({ filters: { reference: [`nomad-build:${outTag}`] } }))[0];
    if (!tmpImage) throw new Error("The builder produced no image.");
    const holder = await d.createContainer({ Image: tmpImage.Id });
    try {
      const sep = tag.lastIndexOf(":");
      const labels = ownerLabels(owner);
      await holder.commit({
        repo: sep > 0 ? tag.slice(0, sep) : tag,
        tag: sep > 0 ? tag.slice(sep + 1) : "latest",
        changes: Object.entries(labels).map(([k, v]) => `LABEL ${JSON.stringify(k)}=${JSON.stringify(v)}`).join("\n"),
      });
    } finally {
      await holder.remove({ force: true }).catch(() => undefined);
      await removeImage(`nomad-build:${outTag}`, { unlabelled: true }).catch(() => undefined);
    }
    const built = await inspectImage(tag);
    if (!built) throw new Error(`Build of "${tag}" finished but the image is missing.`);
    return built.id;
  } catch (err) {
    if (err instanceof RailpackFailure) throw err;
    const mapped: DockerError = mapDockerError(err, `build of "${tag}"`);
    throw new RailpackFailure(step, mapped.message, tail, mapped);
  } finally {
    if (containerId) await removeContainer(containerId, { force: true }).catch(() => undefined);
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    vertexNames = new Map();
  }
}
