import { createHmac } from "node:crypto";
import { defaultReach } from "../deploy/deploy.job.ts";
import { garageAddress, garageLogTail, garageState, GARAGE_ADMIN_PORT, GARAGE_IMAGE, GARAGE_S3_PORT, GARAGE_WEB_PORT, runGarageContainer, startGarage } from "../docker/garage.ts";
import type { Deps } from "../http/deps.ts";
import { sleep } from "../sleep.ts";
import { GARAGE_REGION, GarageError, HttpGarageOps, WEB_ROOT_DOMAIN, type GarageOps } from "./garage-ops.ts";

// Starting Garage and getting it ready (task 6.5). One container for the whole server, started when the first bucket is made and kept running after
// the last one goes (a stopped Garage would save 40 MiB and cost a start-up wait on the next bucket; not worth a second code path).
//
// Its two secrets are not stored anywhere: both come from the install key by HMAC, so they are as safe as the key, the server needs no table for them,
// and a whole-server restore that brings the key file back brings Garage's `rpc_secret` with it (a restored node refuses a different one).

const derive = (key: Buffer, purpose: string) => createHmac("sha256", key).update(`garage:${purpose}`).digest();
/** 64 hex digits: what Garage wants for `rpc_secret`. */
export const rpcSecretOf = (key: Buffer): string => derive(key, "rpc-secret").toString("hex");
export const adminTokenOf = (key: Buffer): string => derive(key, "admin-token").toString("base64url");
/** The server's own S3 key (the file browser's) in Garage's format: `GK` and 24 hex digits, a 64 hex digit secret. Derived, so it needs no storage and comes back with the install key. */
export const platformKeyOf = (key: Buffer): { accessKeyId: string; secret: string } => ({ accessKeyId: `GK${derive(key, "platform-key-id").toString("hex").slice(0, 24)}`, secret: derive(key, "platform-key-secret").toString("hex") });

/** The settings of the spike (docs/spikes/data.md): lmdb, one replica, region `garage`, path style only, website mode under `.web.garage.test`. */
export function garageToml(key: Buffer): string {
  return [
    `metadata_dir = "/var/lib/garage/meta"`, `data_dir = "/var/lib/garage/data"`, `db_engine = "lmdb"`, `replication_factor = 1`,
    `rpc_bind_addr = "0.0.0.0:3901"`, `rpc_secret = "${rpcSecretOf(key)}"`,
    ``, `[s3_api]`, `s3_region = "${GARAGE_REGION}"`, `api_bind_addr = "0.0.0.0:${GARAGE_S3_PORT}"`,
    ``, `[s3_web]`, `bind_addr = "0.0.0.0:${GARAGE_WEB_PORT}"`, `root_domain = "${WEB_ROOT_DOMAIN}"`,
    ``, `[admin]`, `api_bind_addr = "0.0.0.0:${GARAGE_ADMIN_PORT}"`, `admin_token = "${adminTokenOf(key)}"`, ``,
  ].join("\n");
}

type GarageDeps = Pick<Deps, "key"> & { config: Pick<Deps["config"], "appsNetwork" | "garageSuffix"> };
export const DEFAULT_APPS_NETWORK = "nomad-apps";

const STARTUP_MS = 90_000;
// One start at a time: two bucket jobs (or a job and the start-up check) must not both create the container.
const starting = new Map<string, Promise<GarageOps>>();

/**
 * Garage, running, with its layout applied, and a handle to it. Creates the container (and pulls the image) when there is none, starts a stopped one,
 * recreates one whose image is not the pinned one (the volumes are kept). Safe to call from anywhere, any number of times: when it is already
 * serving, this is one inspect and one health call.
 */
export function ensureGarage(deps: GarageDeps): Promise<GarageOps> {
  const suffix = deps.config.garageSuffix ?? "";
  const running = starting.get(suffix);
  if (running) return running;
  const p = start(deps).finally(() => starting.delete(suffix));
  starting.set(suffix, p);
  return p;
}

/** The handle for a handler: a test's own, or the real one. */
export const garageFor = (deps: Pick<Deps, "garage"> & GarageDeps): Promise<GarageOps> => (deps.garage ? deps.garage() : ensureGarage(deps));

/** Garage if it is running now, else undefined: for a read that must not start a container. */
export async function peekGarage(deps: Pick<Deps, "garage"> & GarageDeps): Promise<GarageOps | undefined> {
  if (deps.garage) return deps.garage();
  const addr = await garageAddress(deps.config.garageSuffix, deps.config.appsNetwork ?? DEFAULT_APPS_NETWORK, defaultReach());
  return addr ? new HttpGarageOps({ ...addr, token: adminTokenOf(deps.key), platform: platformKeyOf(deps.key) }) : undefined;
}

async function start(deps: GarageDeps): Promise<GarageOps> {
  const suffix = deps.config.garageSuffix;
  const network = deps.config.appsNetwork ?? DEFAULT_APPS_NETWORK;
  const reach = defaultReach();
  const state = await garageState(suffix);
  if (!state || state.image !== GARAGE_IMAGE) await runGarageContainer({ ...(suffix ? { suffix } : {}), network, config: garageToml(deps.key), publishToLoopback: reach === "published" });
  else if (!state.running) await startGarage(suffix);

  const token = adminTokenOf(deps.key);
  const end = Date.now() + STARTUP_MS;
  let layoutVersion: number | undefined;
  let nodeId: string | undefined;
  let last = "";
  for (; ;) {
    const addr = await garageAddress(suffix, network, reach);
    if (addr) {
      try {
        const res = await fetch(`${addr.adminUrl}/v2/GetClusterStatus`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
        if (res.ok) {
          const s = await res.json() as { layoutVersion: number; nodes: { id: string; isUp: boolean }[] };
          layoutVersion = s.layoutVersion;
          nodeId = s.nodes.find((n) => n.isUp)?.id ?? s.nodes[0]?.id;
          if (nodeId) break;
        } else last = `its admin API answered ${res.status}`;
      } catch (e) { last = e instanceof Error ? e.message : String(e); }
    } else last = "its container is not running";
    if (Date.now() > end) {
      const tail = await garageLogTail(suffix);
      throw new GarageError(`The storage container did not come up in time (${last}).${tail ? ` Its last output: ${tail.slice(-300)}` : ""}`);
    }
    await sleep(500);
  }

  const addr = (await garageAddress(suffix, network, reach))!;
  const ops = new HttpGarageOps({ ...addr, token, platform: platformKeyOf(deps.key) });
  // The first start has no role: it serves nothing until one zone with a (nominal) capacity is applied. A single node, one zone: the capacity is a weight, not a quota.
  if (layoutVersion === 0) {
    await ops.admin("POST", "UpdateClusterLayout", { roles: [{ id: nodeId!, zone: "dc1", capacity: 1_073_741_824, tags: [] }] });
    await ops.admin("POST", "ApplyClusterLayout", { version: 1 });
  }
  for (; ;) {
    const h = await fetch(`${addr.adminUrl}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => undefined);
    if (h?.ok) return ops;
    if (Date.now() > end + 30_000) throw new GarageError(`The storage server started but is not healthy: ${h ? `/health answered ${h.status}` : "/health did not answer"}.`);
    await sleep(300);
  }
}
