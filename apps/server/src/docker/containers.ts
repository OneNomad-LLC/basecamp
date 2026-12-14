import { docker } from "./client.ts";
import { DockerError, isNotFound, mapDockerError } from "./errors.ts";
import { PROJECT_NETWORK_PREFIX } from "./project-networks.ts";
import { LABEL_PORT, type Owner, isManaged, testRunLabels, ownerFilter, ownerFromLabels, ownerLabels } from "./labels.ts";

export interface RunContainerOptions {
  image: string;
  /** Unique container name. Use a generated one; a clash throws container_name_conflict. */
  name: string;
  owner: Owner;
  env?: Record<string, string>;
  /** Extra labels. Product labels always win. */
  labels?: Record<string, string>;
  cpus?: number;
  memoryBytes?: number;
  /** Most processes and threads the container may hold. Default `DEFAULT_PIDS_LIMIT`: a fork bomb stops there instead of taking the host down. */
  pidsLimit?: number;
  /** An existing user-defined network (see ensureNetwork). "host", "none" and "bridge" are refused. */
  network: string;
  /** More networks to join before the container starts (the private networks of the data services attached to the app). One that no longer exists is skipped: its service is gone. */
  extraNetworks?: string[];
  /** Port the app listens on inside the container. */
  port?: number;
  /** Also publish `port` on 127.0.0.1 at a random host port (reachable from the host on any OS). */
  publishPort?: boolean;
  restart?: "no" | "always" | "unless-stopped" | "on-failure";
  /** Only with restart "on-failure". */
  restartMaxRetries?: number;
  command?: string[];
  /** Cap the container's log file (json-file, 10 MB, 3 files) so an app's output cannot fill the disk. Default true. */
  logRotation?: boolean;
  /** Our own named volumes to mount (never host paths): `name` is a volume made by ensureVolume, `path` the folder inside the container. */
  volumes?: { name: string; path: string }[];
}

/** Generous for a Java or Node app with its worker threads; far below what exhausts a host's process table. */
export const DEFAULT_PIDS_LIMIT = 2048;

/** Docker's json-file driver, rotated: at most about 30 MB of log per container. */
export const LOG_ROTATION = { Type: "json-file", Config: { "max-size": "10m", "max-file": "3" } } as const;

/**
 * Create and start a container. App containers never get the Docker socket, privileged mode,
 * host networking, host binds or extra capabilities: those options simply do not exist here (a named volume of ours is not a host bind).
 * Returns the container id.
 */
export async function runContainer(options: RunContainerOptions): Promise<string> {
  const { image, name, owner, network, port } = options;
  if (!name) throw new DockerError("invalid_input", "A container name is required.");
  // Binds also take host paths ("/etc:/x"): only a plain volume name and an absolute container path get through.
  for (const v of options.volumes ?? []) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.name) || !v.path.startsWith("/") || v.path.includes(":")) {
      throw new DockerError("invalid_input", `Volume "${v.name}" at "${v.path}" is not allowed for app containers.`);
    }
  }
  if (!network || ["host", "none", "bridge"].includes(network)) {
    throw new DockerError("invalid_input", `Network "${network}" is not allowed for app containers; use a named private network.`);
  }
  const portKey = port ? `${port}/tcp` : undefined;
  const d = docker();
  let id: string | undefined;
  try {
    const container = await d.createContainer({
      name,
      Image: image,
      Env: Object.entries(options.env ?? {}).map(([k, v]) => `${k}=${v}`),
      Labels: ownerLabels(owner, { ...options.labels, ...testRunLabels(), ...(port ? { [LABEL_PORT]: String(port) } : {}) }),
      ...(options.command ? { Cmd: options.command } : {}),
      ...(portKey ? { ExposedPorts: { [portKey]: {} } } : {}),
      HostConfig: {
        NetworkMode: network,
        Privileged: false,
        CapDrop: ["NET_RAW"], // no ARP spoofing or raw sockets on the project's bridge
        ReadonlyRootfs: false,
        SecurityOpt: ["no-new-privileges"],
        PidsLimit: options.pidsLimit ?? DEFAULT_PIDS_LIMIT,
        ...(options.volumes?.length ? { Binds: options.volumes.map((v) => `${v.name}:${v.path}`) } : {}),
        ...(options.logRotation === false ? {} : { LogConfig: { Type: LOG_ROTATION.Type, Config: { ...LOG_ROTATION.Config } } }),
        RestartPolicy: {
          Name: options.restart ?? "no",
          ...(options.restart === "on-failure" && options.restartMaxRetries ? { MaximumRetryCount: options.restartMaxRetries } : {}),
        },
        ...(options.memoryBytes ? { Memory: options.memoryBytes, MemorySwap: options.memoryBytes } : {}),
        ...(options.cpus ? { NanoCpus: Math.round(options.cpus * 1e9) } : {}),
        ...(portKey && options.publishPort ? { PortBindings: { [portKey]: [{ HostIp: "127.0.0.1", HostPort: "" }] } } : {}),
      },
    });
    id = container.id;
    for (const n of options.extraNetworks ?? []) {
      try { await d.getNetwork(n).connect({ Container: id }); } catch (e) { if (!isNotFound(e)) throw e; }
    }
    await container.start();
    return id;
  } catch (err) {
    if (id) await removeContainer(id, { force: true }).catch(() => undefined);
    throw mapDockerError(err, `container "${name}" (image "${image}")`);
  }
}

/** Stop a container we own. Already stopped or gone is fine. */
export async function stopContainer(idOrName: string, options: { timeoutSeconds?: number } = {}): Promise<void> {
  try {
    const c = docker().getContainer(idOrName);
    await assertManaged(idOrName);
    await c.stop({ t: options.timeoutSeconds ?? 10 });
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 404 || status === 304) return;
    throw mapDockerError(err, `container "${idOrName}"`);
  }
}

/** Restart a container we own: Docker stops it (SIGTERM, then SIGKILL after its 10 seconds) and starts it again under the same name and settings. */
export async function restartContainer(idOrName: string): Promise<void> {
  try {
    await assertManaged(idOrName);
    await docker().getContainer(idOrName).restart();
  } catch (err) {
    throw mapDockerError(err, `container "${idOrName}"`);
  }
}

/** Change the restart policy of a container we own, running or not. */
export async function setRestartPolicy(idOrName: string, policy: NonNullable<RunContainerOptions["restart"]>): Promise<void> {
  try {
    await assertManaged(idOrName);
    await docker().getContainer(idOrName).update({ RestartPolicy: { Name: policy } });
  } catch (err) {
    throw mapDockerError(err, `container "${idOrName}"`);
  }
}

/** Remove a container we own. Already gone is fine. Anonymous volumes go with it. */
export async function removeContainer(idOrName: string, options: { force?: boolean } = {}): Promise<void> {
  try {
    await assertManaged(idOrName);
    await docker().getContainer(idOrName).remove({ force: options.force ?? false, v: true });
  } catch (err) {
    if (isNotFound(err)) return;
    throw mapDockerError(err, `container "${idOrName}"`);
  }
}

async function assertManaged(idOrName: string): Promise<void> {
  const info = await docker().getContainer(idOrName).inspect();
  if (!isManaged(info.Config.Labels)) {
    throw new DockerError("not_managed", `Container "${idOrName}" was not created by this product; leaving it alone.`);
  }
}

export type ContainerHealth = "none" | "starting" | "healthy" | "unhealthy";

export interface Endpoint {
  host: string;
  port: number;
}

export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  /** Docker's state: created, running, paused, restarting, removing, exited, dead. */
  status: string;
  running: boolean;
  exitCode: number;
  oomKilled: boolean;
  /** Docker's own error text for a failed start, if any. */
  error: string;
  startedAt: Date | undefined;
  finishedAt: Date | undefined;
  restartCount: number;
  health: ContainerHealth;
  owner: Owner | undefined;
  /** The names of the networks it is on. */
  networks: string[];
  /** Reachable from other containers on the same network: its address on its project network, else on the first network it has. */
  internalAddress: Endpoint | undefined;
  /** Reachable from the host (127.0.0.1), when the container was run with publishPort. */
  publishedAddress: Endpoint | undefined;
}

function date(s: string): Date | undefined {
  const t = new Date(s);
  return Number.isNaN(t.getTime()) || t.getUTCFullYear() < 2 ? undefined : t;
}

/** Inspect a container. Returns undefined when it does not exist. */
export async function inspectContainer(idOrName: string): Promise<ContainerInfo | undefined> {
  try {
    const i = await docker().getContainer(idOrName).inspect();
    const labels = i.Config.Labels ?? {};
    const port = Number(labels[LABEL_PORT]) || Number(Object.keys(i.Config.ExposedPorts ?? {})[0]?.split("/")[0]) || undefined;
    const nets = Object.entries(i.NetworkSettings.Networks ?? {});
    // A data service's network can come first in the list, and the server is not on every one of those: ask for the project network's address.
    const ip = (nets.find(([n]) => n.startsWith(PROJECT_NETWORK_PREFIX)) ?? nets.find(([, n]) => n.IPAddress))?.[1].IPAddress || undefined;
    const bound = port ? i.NetworkSettings.Ports?.[`${port}/tcp`]?.[0] : undefined;
    return {
      id: i.Id,
      name: i.Name.replace(/^\//, ""),
      image: i.Config.Image,
      status: i.State.Status,
      running: i.State.Running,
      exitCode: i.State.ExitCode,
      oomKilled: i.State.OOMKilled,
      error: i.State.Error ?? "",
      startedAt: date(i.State.StartedAt),
      finishedAt: date(i.State.FinishedAt),
      restartCount: i.RestartCount,
      health: ((i.State as { Health?: { Status?: string } }).Health?.Status ?? "none") as ContainerHealth,
      owner: ownerFromLabels(labels),
      networks: nets.map(([n]) => n),
      internalAddress: ip && port ? { host: ip, port } : undefined,
      publishedAddress: bound?.HostPort ? { host: "127.0.0.1", port: Number(bound.HostPort) } : undefined,
    };
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `container "${idOrName}"`);
  }
}

/** The image of every container we created, running or not: one list call, no inspect per container. */
export async function containerImages(): Promise<Set<string>> {
  try {
    const list = await docker().listContainers({ all: true, filters: { label: ownerFilter() } });
    return new Set(list.map((c) => c.Image));
  } catch (err) {
    throw mapDockerError(err, "container list");
  }
}

/** List containers we created (running or not), optionally narrowed to an app or deployment. */
export async function listContainers(owner: Partial<Owner> = {}): Promise<ContainerInfo[]> {
  try {
    const list = await docker().listContainers({ all: true, filters: { label: ownerFilter(owner) } });
    const infos = await Promise.all(list.map((c) => inspectContainer(c.Id)));
    return infos.filter((i): i is ContainerInfo => i !== undefined);
  } catch (err) {
    throw mapDockerError(err, "container list");
  }
}
