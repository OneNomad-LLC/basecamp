import { hostname } from "node:os";
import { docker } from "./client.ts";
import { DockerError, isNotFound, mapDockerError } from "./errors.ts";
import { ensureNetwork, removeNetwork } from "./networks.ts";
import { allocateSubnet } from "./subnets.ts";

// One bridge network per project: the app containers of a project (production and previews) join it and nothing else, so an app reaches the
// apps of its own project by container name and no app of another project. Caddy and the server join every project network (Caddy sends
// visitors to an app by its container name; the server health-checks it). Garage and Postgres are not on them.

export const PROJECT_NETWORK_PREFIX = "nomad-prj-";
export const projectNetworkName = (projectId: string): string => `${PROJECT_NETWORK_PREFIX}${projectId}`;

export interface ProjectNetworkOptions {
  /** The IPv4 range project subnets are carved from, in /24s. */
  pool: string;
  /** Containers to put on the network: the proxy, and this server (named by its own hostname, which Docker sets to the container id). One that does not exist is skipped. */
  platform: readonly (string | undefined)[];
}

/** The containers a project network must reach: Caddy by name, and this process's own container when it runs in one. */
export const platformContainers = (caddyContainer: string | undefined): string[] => [caddyContainer ?? "nomad-caddy", hostname()];

// One allocation at a time in this process: two projects deploying together must not pick the same free subnet.
let queue: Promise<unknown> = Promise.resolve();
const serialised = <T>(fn: () => Promise<T>): Promise<T> => { const run = queue.then(fn, fn); queue = run.catch(() => undefined); return run; };

/** Connects a container to a network. False when the container does not exist; already connected counts as connected. */
export async function connectToNetwork(network: string, container: string): Promise<boolean> {
  try {
    await docker().getNetwork(network).connect({ Container: container });
    return true;
  } catch (e) {
    const err = e as { statusCode?: number; message?: string };
    if (err.statusCode === 403 && /already exists in network/i.test(err.message ?? "")) return true;
    if (isNotFound(e) && /No such container/i.test(err.message ?? "")) return false;
    throw mapDockerError(e, `network "${network}"`);
  }
}

/** Takes a container off a network. Not connected, or gone, is fine. */
export async function disconnectFromNetwork(network: string, container: string): Promise<void> {
  try {
    await docker().getNetwork(network).disconnect({ Container: container, Force: false });
  } catch (e) {
    const err = e as { statusCode?: number; message?: string };
    if (isNotFound(e) || /is not connected/i.test(err.message ?? "")) return; // Docker answers 500 for "not connected"
    throw mapDockerError(e, `network "${network}"`);
  }
}

async function takenSubnets(): Promise<string[]> {
  const nets = await docker().listNetworks();
  return nets.flatMap((n) => (n.IPAM?.Config ?? []).flatMap((c: { Subnet?: string }) => (c.Subnet ? [c.Subnet] : [])));
}

/**
 * The project's network, made on first use with a subnet from the pool that no Docker network has, and the platform containers connected to it.
 * Safe to call at any time and repeatedly. Returns the network's name and which platform containers are on it.
 */
export function ensureProjectNetwork(projectId: string, o: ProjectNetworkOptions): Promise<{ name: string; attached: string[] }> {
  const name = projectNetworkName(projectId);
  return serialised(async () => {
    const exists = (await docker().listNetworks({ filters: { name: [name] } })).some((n) => n.Name === name);
    if (!exists) {
      // A network made by someone else between the listing and the create overlaps ours: look again, a few times.
      for (let attempt = 1; ; attempt++) {
        const subnet = allocateSubnet(o.pool, await takenSubnets(), projectId);
        if (!subnet) throw new DockerError("docker_error", `No free subnet is left in ${o.pool} for the network of project ${projectId}.`);
        try { await ensureNetwork(name, { subnet }); break; } catch (e) { if (attempt >= 3) throw e; }
      }
    }
    const attached: string[] = [];
    for (const c of o.platform) if (c && await connectToNetwork(name, c)) attached.push(c);
    return { name, attached };
  });
}

/** The project networks that exist, by name. */
export async function listProjectNetworks(): Promise<string[]> {
  try {
    return (await docker().listNetworks({ filters: { name: [PROJECT_NETWORK_PREFIX] } })).map((n) => n.Name).filter((n) => n.startsWith(PROJECT_NETWORK_PREFIX));
  } catch (e) {
    throw mapDockerError(e, "network list");
  }
}

/** Removes a project's network after taking the platform containers off it. Fails (DockerError) while an app container is still on it. Gone already is fine. */
export async function removeProjectNetwork(projectId: string, platform: ProjectNetworkOptions["platform"]): Promise<void> {
  const name = projectNetworkName(projectId);
  for (const c of platform) if (c) await disconnectFromNetwork(name, c);
  await removeNetwork(name);
}
