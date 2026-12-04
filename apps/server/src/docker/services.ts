import { createServer } from "node:net";
import { docker } from "./client.ts";
import { isNotFound, mapDockerError } from "./errors.ts";
import { ensureImagePulled } from "./images.ts";
import { LABEL_MANAGED, testRunLabels } from "./labels.ts";
import { ensureNetwork, removeNetwork } from "./networks.ts";
import { LOG_ROTATION, removeContainer, type ContainerHealth } from "./containers.ts";
import { LABEL_VOLUME_KIND, removeVolume } from "./volumes.ts";

// The Docker side of a data service (task 6.2): one container with its own volume on its own private network, found by the service label.
// Nothing here knows Postgres; `services/postgres.ts` decides the image, the settings and the paths. App containers join `serviceNetworkName(id)`.

export const LABEL_SERVICE = "dev.nomad-deploy.service";
export const SERVICE_VOLUME_KIND = "service-data";

export const serviceContainerName = (id: string): string => `nd-svc-${id}`;
export const serviceVolumeName = (id: string): string => `nomad-svc-${id}`;
export const serviceNetworkName = (id: string): string => `nomad-svcnet-${id}`;

export interface RunServiceContainerOptions {
  id: string;
  image: string;
  /** The name apps use on the service's network. */
  alias: string;
  env: Record<string, string>;
  entrypoint?: string[];
  command: string[];
  memoryBytes: number;
  /** Where the volume is mounted in the container. */
  dataPath: string;
  /** Shell command for Docker's health check, run in the container. */
  healthCommand: string;
  /** The port the service listens on inside the container. */
  port: number;
  /** Publish `port` on every interface of the host at this port. Absent: never published. */
  hostPort?: number;
}

/** A free high port on this host, for public access. Another process may take it before the container binds it: then the start fails and says so. */
export const freeHostPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "0.0.0.0", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
  });

/**
 * (Re)creates the service's container from `options`: an old one under this service's name is removed first, the volume and network are kept
 * (or made), so the data survives. Returns the container id once it is started; it is up when `serviceHealth` says `healthy`.
 */
export async function runServiceContainer(o: RunServiceContainerOptions): Promise<string> {
  const name = serviceContainerName(o.id);
  const network = serviceNetworkName(o.id);
  const d = docker();
  let created: string | undefined;
  try {
    await ensureImagePulled(o.image);
    await removeContainer(name, { force: true });
    await ensureNetwork(network);
    await d.createVolume({ Name: serviceVolumeName(o.id), Labels: { [LABEL_MANAGED]: "true", [LABEL_SERVICE]: o.id, [LABEL_VOLUME_KIND]: SERVICE_VOLUME_KIND, ...testRunLabels() } });
    const key = `${o.port}/tcp`;
    const c = await d.createContainer({
      name, Image: o.image,
      Env: Object.entries(o.env).map(([k, v]) => `${k}=${v}`),
      Labels: { [LABEL_MANAGED]: "true", [LABEL_SERVICE]: o.id, ...testRunLabels() },
      ...(o.entrypoint ? { Entrypoint: o.entrypoint } : {}),
      Cmd: o.command,
      ExposedPorts: { [key]: {} },
      Healthcheck: { Test: ["CMD-SHELL", o.healthCommand], Interval: 2e9, Timeout: 3e9, Retries: 30, StartPeriod: 2e9 },
      HostConfig: {
        NetworkMode: network,
        Privileged: false, SecurityOpt: ["no-new-privileges"], PidsLimit: 512,
        Binds: [`${serviceVolumeName(o.id)}:${o.dataPath}`],
        LogConfig: { Type: LOG_ROTATION.Type, Config: { ...LOG_ROTATION.Config } },
        RestartPolicy: { Name: "unless-stopped" },
        Memory: o.memoryBytes, MemorySwap: o.memoryBytes,
        ...(o.hostPort ? { PortBindings: { [key]: [{ HostIp: "0.0.0.0", HostPort: String(o.hostPort) }] } } : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [o.alias] } } },
    });
    created = c.id;
    await c.start();
    return c.id;
  } catch (err) {
    if (created) await removeContainer(created, { force: true }).catch(() => undefined);
    throw mapDockerError(err, `service container "${name}"`);
  }
}

/** What the container is doing: absent when there is none. `health` is Docker's, from the check the service declared. */
export async function serviceState(id: string): Promise<{ running: boolean; health: ContainerHealth; oomKilled: boolean; exitCode: number } | undefined> {
  try {
    const i = await docker().getContainer(serviceContainerName(id)).inspect();
    const health = ((i.State as { Health?: { Status?: string } }).Health?.Status ?? "none") as ContainerHealth;
    return { running: i.State.Running, health, oomKilled: i.State.OOMKilled, exitCode: i.State.ExitCode };
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `service container "${serviceContainerName(id)}"`);
  }
}

/** The last lines the container wrote, for the reason a failed start gives. */
export async function serviceLogTail(id: string, lines = 8): Promise<string> {
  try {
    const out = await docker().getContainer(serviceContainerName(id)).logs({ stdout: true, stderr: true, tail: lines }) as unknown as Buffer;
    // Without a TTY the stream is framed: 8 bytes of header per chunk. Dropping the control bytes is enough for a short tail.
    return [...out.toString("utf8")].filter((c) => c >= " " || c === "\n").join("").trim();
  } catch {
    return "";
  }
}

/** The IPv4 subnet and gateway of the service's network (Docker picks them). */
export async function serviceNetworkRange(id: string): Promise<{ subnet: string; gateway: string } | undefined> {
  try {
    const info = await docker().getNetwork(serviceNetworkName(id)).inspect() as { IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] } };
    const v4 = (info.IPAM?.Config ?? []).find((c) => c.Subnet && !c.Subnet.includes(":"));
    return v4?.Subnet && v4.Gateway ? { subnet: v4.Subnet, gateway: v4.Gateway } : undefined;
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw mapDockerError(err, `network "${serviceNetworkName(id)}"`);
  }
}

/** Removes the container, then its network, then the volume (the data). Each step treats "already gone" as done, so a repeat finishes what a failed run left. */
export async function removeServiceObjects(id: string): Promise<void> {
  await removeContainer(serviceContainerName(id), { force: true });
  // App containers that joined stay connected after the service is gone and would keep the network: let them go (they lose their database, as they should).
  try {
    const net = docker().getNetwork(serviceNetworkName(id));
    const info = await net.inspect() as { Containers?: Record<string, unknown> };
    for (const cid of Object.keys(info.Containers ?? {})) await net.disconnect({ Container: cid, Force: true });
  } catch (err) {
    if (!isNotFound(err)) throw mapDockerError(err, `network "${serviceNetworkName(id)}"`);
  }
  await removeNetwork(serviceNetworkName(id));
  await removeVolume(serviceVolumeName(id));
}
