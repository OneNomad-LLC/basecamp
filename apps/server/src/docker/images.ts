import type { PassThrough } from "node:stream";
import { readdir } from "node:fs/promises";
import { docker } from "./client.ts";
import { DockerError, isNotFound, mapDockerError } from "./errors.ts";
import { type Owner, isManaged, ownerFilter, ownerFromLabels, ownerLabels } from "./labels.ts";

export interface BuildImageOptions {
  /** Directory containing the build context (and the Dockerfile). */
  contextDir: string;
  /** Image tag, e.g. "nomad/app_123:dep_456". */
  tag: string;
  owner: Owner;
  /** Dockerfile path relative to contextDir. Default "Dockerfile". */
  dockerfile?: string;
  /** Hard memory cap for build steps, in bytes (swap disabled). */
  memoryBytes?: number;
  /** CPU cap in cores (1.5 = a core and a half). */
  cpus?: number;
  buildArgs?: Record<string, string>;
  /** Called with each line of builder output, in order. */
  onOutput?: (line: string) => void;
  signal?: AbortSignal;
}

interface BuildEvent {
  stream?: string;
  error?: string;
  errorDetail?: { message?: string };
}

/**
 * Build an image from a directory. Resolves with the image id.
 * Rejects with DockerError("build_failed") whose `step` is the last "Step N/M" line seen.
 * dockerode tars the directory and applies its .dockerignore.
 */
export async function buildImage(options: BuildImageOptions): Promise<string> {
  const { contextDir, tag, owner, onOutput, signal } = options;
  const cpuPeriod = 100_000;
  const d = docker();
  let step: string | undefined;
  try {
    const stream = await d.buildImage({ context: contextDir, src: await readdir(contextDir) }, {
      t: tag,
      dockerfile: options.dockerfile ?? "Dockerfile",
      labels: ownerLabels(owner),
      rm: true,
      forcerm: true,
      ...(options.memoryBytes ? { memory: options.memoryBytes, memswap: options.memoryBytes } : {}),
      ...(options.cpus ? { cpuperiod: cpuPeriod, cpuquota: Math.round(options.cpus * cpuPeriod) } : {}),
      ...(options.buildArgs ? { buildargs: options.buildArgs } : {}),
    });
    const onAbort = () => (stream as unknown as PassThrough).destroy(new Error("build cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        d.modem.followProgress(
          stream,
          (err: Error | null, events: BuildEvent[]) => {
            if (err) return reject(err);
            const failed = events.find((e) => e.error || e.errorDetail);
            if (failed) return reject(new Error(failed.errorDetail?.message ?? failed.error));
            resolve();
          },
          (e: BuildEvent) => {
            if (!e.stream) return;
            for (const line of e.stream.split(/\r?\n/)) {
              if (!line) continue;
              if (/^Step \d+\/\d+ ?:/.test(line)) step = line;
              onOutput?.(line);
            }
          },
        );
      });
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  } catch (err) {
    const stepOpt = step ? { step } : {};
    if (signal?.aborted) throw new DockerError("build_failed", "The build was cancelled.", { cause: err, ...stepOpt });
    const mapped = mapDockerError(err, `build of "${tag}"`);
    if (mapped.code !== "docker_error") throw mapped;
    throw new DockerError("build_failed", `Build of "${tag}" failed: ${(err as Error).message}`, { cause: err, ...stepOpt });
  }
  const built = await inspectImage(tag);
  if (!built) throw new DockerError("build_failed", `Build of "${tag}" finished but the image is missing.`);
  return built.id;
}

export interface ImageInfo {
  id: string;
  tags: string[];
  sizeBytes: number;
  created: Date;
  owner?: Owner;
}

export async function inspectImage(ref: string): Promise<ImageInfo | undefined> {
  try {
    const i = await docker().getImage(ref).inspect();
    const owner = ownerFromLabels(i.Config?.Labels);
    return {
      id: i.Id,
      tags: i.RepoTags ?? [],
      sizeBytes: i.Size,
      created: new Date(i.Created),
      ...(owner ? { owner } : {}),
    };
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `image "${ref}"`);
  }
}

/** What an image will run as: its working directory and user, as the image says (both may be empty). Undefined when the image does not exist. */
export async function inspectImageRuntime(ref: string): Promise<{ workingDir: string; user: string } | undefined> {
  try {
    const c = (await docker().getImage(ref).inspect()).Config;
    return { workingDir: c?.WorkingDir ?? "", user: c?.User ?? "" };
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `image "${ref}"`);
  }
}

/** List images we built, optionally narrowed to an app or deployment. Newest first. */
export async function listImages(owner: Partial<Owner> = {}): Promise<ImageInfo[]> {
  try {
    const list = await docker().listImages({ filters: { label: ownerFilter(owner) } });
    return list
      .map((i) => {
        const o = ownerFromLabels(i.Labels);
        return {
          id: i.Id,
          tags: (i.RepoTags ?? []).filter((t) => t !== "<none>:<none>"),
          sizeBytes: i.Size,
          created: new Date(i.Created * 1000),
          ...(o ? { owner: o } : {}),
        };
      })
      .sort((a, b) => b.created.getTime() - a.created.getTime());
  } catch (err) {
    throw mapDockerError(err, "image list");
  }
}

/**
 * Remove an image we built, by tag or id. Already gone is fine.
 * Refuses images without our label (e.g. a base image) so cleanup never touches the host's own images.
 */
export async function removeImage(ref: string, options: { force?: boolean; unlabelled?: boolean } = {}): Promise<void> {
  try {
    const img = docker().getImage(ref);
    const info = await img.inspect();
    // `unlabelled`: the builder's own scratch image, loaded from a tarball (which carries no labels) under a random tag of ours.
    if (!options.unlabelled && !isManaged(info.Config?.Labels)) {
      throw new DockerError("not_managed", `Image "${ref}" was not built by this product; leaving it alone.`);
    }
    // noprune: by default Docker also deletes untagged parent layers nothing tagged uses. A build of another app
    // that has just taken one of those layers from the cache then fails with "unable to find image sha256:...".
    // Untagged layers are reclaimed by `pruneDanglingLayers` when no build can be running.
    await img.remove({ force: options.force ?? false, noprune: true });
  } catch (err) {
    if (isNotFound(err)) return;
    throw mapDockerError(err, `image "${ref}"`);
  }
}

/**
 * Delete untagged layers left behind by builds and by `removeImage` (which keeps them, see there). Call it when the
 * server starts, before it claims jobs. Only layers older than an hour, so a build running in another process is safe.
 * shortcut: untagged layers pile up between server starts; upgrade to BuildKit for Dockerfile builds (its cache has no
 * such race) or sweep on a timer when a server goes weeks between restarts.
 */
export async function pruneDanglingLayers(): Promise<void> {
  try {
    await docker().pruneImages({ filters: { dangling: ["true"], until: ["1h"] } });
  } catch (err) {
    throw mapDockerError(err, "image prune");
  }
}

/** Pull a public image if it is not already present locally. */
export async function ensureImagePulled(ref: string, onOutput?: (line: string) => void): Promise<void> {
  const d = docker();
  try {
    await d.getImage(ref).inspect();
    return;
  } catch (err) {
    if (!isNotFound(err)) throw mapDockerError(err, `image "${ref}"`);
  }
  try {
    const stream = await d.pull(ref);
    await new Promise<void>((resolve, reject) => {
      d.modem.followProgress(
        stream,
        (e: Error | null) => (e ? reject(e) : resolve()),
        (ev: { status?: string }) => {
          if (ev.status) onOutput?.(ev.status);
        },
      );
    });
  } catch (err) {
    throw mapDockerError(err, `image "${ref}"`);
  }
}
