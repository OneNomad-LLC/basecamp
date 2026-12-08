import { docker } from "./client.ts";
import { DockerError, mapDockerError } from "./errors.ts";
import { LABEL_MANAGED, testRunLabels } from "./labels.ts";

export interface EnsureNetworkOptions {
  /**
   * Internal networks have no route to the outside world, and Docker cannot publish ports from them.
   * Default false: a private bridge, isolated from other networks but able to reach out (apps need that).
   */
  internal?: boolean;
  /** The host-side interface name, so a firewall rule can name it (Docker's own, br-<id>, changes on every creation). At most 15 characters. */
  bridgeName?: string;
  /** An explicit IPv4 subnet (CIDR) instead of one from Docker's default pools. */
  subnet?: string;
}

async function findNetwork(name: string) {
  return (await docker().listNetworks({ filters: { name: [name] } })).find((n) => n.Name === name);
}

/** Create a labelled bridge network if it does not exist. Safe to call repeatedly. Returns the network id. */
export async function ensureNetwork(name: string, options: EnsureNetworkOptions = {}): Promise<string> {
  if (!name || ["host", "none", "bridge"].includes(name)) {
    throw new DockerError("invalid_input", `"${name}" is not allowed as a product network name.`);
  }
  try {
    const existing = await findNetwork(name);
    if (existing) return existing.Id;
    const created = await docker().createNetwork({
      Name: name,
      Driver: "bridge",
      Internal: options.internal ?? false,
      ...(options.subnet ? { IPAM: { Driver: "default", Config: [{ Subnet: options.subnet }] } } : {}),
      ...(options.bridgeName ? { Options: { "com.docker.network.bridge.name": options.bridgeName } } : {}),
      Labels: { ...testRunLabels(), [LABEL_MANAGED]: "true" },
    });
    return created.id;
  } catch (err) {
    // Lost a create race with another caller: the network now exists.
    try {
      const again = await findNetwork(name);
      if (again) return again.Id;
    } catch {
      /* fall through to the original error */
    }
    throw mapDockerError(err, `network "${name}"`);
  }
}

/** Remove a product network. A network that is already gone is fine. Refuses networks we did not create. */
export async function removeNetwork(name: string): Promise<void> {
  try {
    const net = await findNetwork(name);
    if (!net) return;
    if (net.Labels?.[LABEL_MANAGED] !== "true") {
      throw new DockerError("not_managed", `Network "${name}" was not created by this product; leaving it alone.`);
    }
    await docker().getNetwork(net.Id).remove();
  } catch (err) {
    throw mapDockerError(err, `network "${name}"`);
  }
}
