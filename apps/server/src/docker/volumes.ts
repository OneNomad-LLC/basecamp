import { docker } from "./client.ts";
import { DockerError, isNotFound, mapDockerError } from "./errors.ts";
import { ensureImagePulled } from "./images.ts";
import { LABEL_APP, ownerLabels, testRunLabels, type Owner } from "./labels.ts";

const safe = (appId: string) => appId.replace(/[^a-zA-Z0-9_.-]/g, "_");

const BUILD_CACHE_PREFIX = "nomad-buildcache-";

/** The BuildKit cache volume of an app's builds. The one place that knows the name rule. */
export const buildCacheVolume = (appId: string): string => `${BUILD_CACHE_PREFIX}${safe(appId)}`;

/** The build-cache volumes on the daemon. Docker made them when a build first mounted one, so they carry no label: found by name, with the day each was made. */
export async function listBuildCacheVolumes(): Promise<{ name: string; createdAt: Date | undefined }[]> {
  try {
    const r = await docker().listVolumes();
    return (r.Volumes ?? []).filter((v) => v.Name.startsWith(BUILD_CACHE_PREFIX)).map((v) => {
      const at = (v as { CreatedAt?: string }).CreatedAt;
      return { name: v.Name, createdAt: at ? new Date(at) : undefined };
    });
  } catch (err) {
    throw mapDockerError(err, "volume list");
  }
}

/** The volume that holds a Next.js app's `.next/cache` (task 5.2): one per app, shared by every version of it. */
export const nextCacheVolume = (appId: string): string => `nomad-nextcache-${safe(appId)}`;

/** Marks a volume as one of ours and says what it is for, so sweeps find it by label and never by name. */
export const LABEL_VOLUME_KIND = "dev.nomad-deploy.volume";
export const NEXT_CACHE_KIND = "next-cache";

/** Create a labelled volume. An existing one (same name) is left as it is. */
export async function ensureVolume(name: string, owner: Owner, kind: string): Promise<void> {
  try {
    await docker().createVolume({ Name: name, Labels: ownerLabels(owner, { [LABEL_VOLUME_KIND]: kind, ...testRunLabels() }) });
  } catch (err) {
    throw mapDockerError(err, `volume "${name}"`);
  }
}

/** The volumes of one kind we created, with the app each belongs to. */
export async function listVolumes(kind: string): Promise<{ name: string; appId: string | undefined }[]> {
  try {
    const r = await docker().listVolumes({ filters: { label: [`${LABEL_VOLUME_KIND}=${kind}`] } });
    return (r.Volumes ?? []).map((v) => ({ name: v.Name, appId: (v.Labels as Record<string, string> | null)?.[LABEL_APP] }));
  } catch (err) {
    throw mapDockerError(err, "volume list");
  }
}

/** Remove a volume. A volume that is already gone is fine. */
export async function removeVolume(name: string): Promise<void> {
  try {
    await docker().getVolume(name).remove();
  } catch (err) {
    if (!isNotFound(err)) throw mapDockerError(err, `volume "${name}"`);
  }
}

export const HELPER_IMAGE = "busybox:1.36";
const HELPER_MEMORY = 128 * 1024 * 1024;

export interface RunHelperOptions {
  volume: string;
  owner: Owner;
  /** Shell script run as root with the volume at /v. */
  script: string;
  /** Default busybox. A named image user can only be resolved by that image's own /etc/passwd, so chown runs in it. */
  image?: string;
  timeoutMs?: number;
}

/**
 * Run a short-lived root container with one of our volumes at /v, no network, and return what the script printed.
 * Used to chown a volume for the app's user and to measure and trim it: the server cannot touch a volume's files itself.
 * A non-zero exit throws.
 */
export async function runVolumeHelper(o: RunHelperOptions): Promise<string> {
  const image = o.image ?? HELPER_IMAGE;
  const d = docker();
  let id: string | undefined;
  try {
    await ensureImagePulled(image);
    const c = await d.createContainer({
      Image: image, User: "0", Entrypoint: ["sh", "-c"], Cmd: [o.script], Tty: true,
      Labels: ownerLabels(o.owner, testRunLabels()),
      HostConfig: { NetworkMode: "none", Binds: [`${o.volume}:/v`], Memory: HELPER_MEMORY, MemorySwap: HELPER_MEMORY, PidsLimit: 64, SecurityOpt: ["no-new-privileges"] },
    });
    id = c.id;
    await c.start();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DockerError("docker_error", `The helper for volume "${o.volume}" took too long.`)), o.timeoutMs ?? 60_000); });
    const { StatusCode } = await Promise.race([c.wait() as Promise<{ StatusCode: number }>, late]).finally(() => clearTimeout(timer));
    const out = (await c.logs({ stdout: true, stderr: true })).toString("utf8").replace(/\r\n/g, "\n").trim(); // a TTY ends lines with CRLF
    if (StatusCode !== 0) throw new DockerError("docker_error", `The helper for volume "${o.volume}" exited with ${StatusCode}: ${out.slice(-300)}`);
    return out;
  } catch (err) {
    throw mapDockerError(err, `volume "${o.volume}"`);
  } finally {
    if (id) await d.getContainer(id).remove({ force: true, v: true }).catch(() => undefined);
  }
}
