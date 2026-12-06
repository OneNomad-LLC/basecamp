import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { service } from "../db/schema.ts";
import { DockerError } from "../docker/errors.ts";
import { ensureNetwork } from "../docker/networks.ts";
import { runServiceContainer, serviceLogTail, serviceNetworkName, serviceNetworkRange, serviceState } from "../docker/services.ts";
import type { Deps } from "../http/deps.ts";
import { registerHandler } from "../jobs/queue.ts";
import { sleep } from "../sleep.ts";
import { readCredentials } from "./env.ts";
import { kinds } from "./kinds.ts";

// One job makes (or remakes) a service's container from its row: the first start, and every change after it (memory, public access, restart).
// The row says what is wanted; this makes the container match and records `running`, or `failed` with the reason. Safe to run twice.

export const PROVISION_JOB_TYPE = "provision_service";
const HEALTHY_WAIT_MS = 120_000;

export interface ProvisionContext { db: Db; key: Buffer; healthyWaitMs?: number }

async function fail(db: Db, id: string, reason: string): Promise<void> {
  await db.update(service).set({ status: "failed", statusReason: reason.slice(0, 500), updatedAt: new Date() }).where(and(eq(service.id, id), eq(service.status, "creating")));
}

export async function provisionService(ctx: ProvisionContext, serviceId: string, signal: AbortSignal): Promise<void> {
  const { db } = ctx;
  const [row] = await db.select().from(service).where(eq(service.id, serviceId));
  if (!row || row.status !== "creating") return; // gone, being deleted, or already settled by another run
  const kind = kinds[row.kind];
  if (!kind) return fail(db, row.id, `This server does not know how to run a ${row.kind} service.`);
  const credentials = readCredentials(row.credentials, ctx.key);
  try {
    await ensureNetwork(serviceNetworkName(row.id));
    const network = await serviceNetworkRange(row.id);
    if (!network) throw new Error("The service's network has no IPv4 range to allow the apps from.");
    await runServiceContainer(kind.container({
      id: row.id, slug: row.slug, version: row.version, memoryMb: row.memoryMb, credentials, network, extensions: row.extensions,
      ...(row.publicAccess && row.publicPort ? { hostPort: row.publicPort } : {}),
    }));
    const end = Date.now() + (ctx.healthyWaitMs ?? HEALTHY_WAIT_MS);
    for (;;) {
      if (signal.aborted) throw new Error("The server stopped while this was being set up. Restart the service to try again.");
      const state = await serviceState(row.id);
      if (state?.health === "healthy") break;
      if (!state || (!state.running && state.exitCode !== 0) || Date.now() > end) {
        const tail = (await serviceLogTail(row.id)).split(credentials.password ?? "\0").join("***");
        throw new Error(`${state ? (state.running ? "It did not answer in time." : `It exited with code ${state.exitCode}${state.oomKilled ? " (out of memory: raise its memory limit)" : ""}.`) : "Its container is gone."}${tail ? ` Its last output: ${tail.slice(-300)}` : ""}`);
      }
      await sleep(500);
    }
    await db.update(service).set({ status: "running", statusReason: null, updatedAt: new Date() }).where(and(eq(service.id, row.id), eq(service.status, "creating")));
  } catch (e) {
    await fail(db, row.id, e instanceof DockerError || e instanceof Error ? e.message : "The service could not be started.");
  }
}

export default function registerProvisionJob(deps: Pick<Deps, "db" | "key">): void {
  registerHandler(PROVISION_JOB_TYPE, (job, signal) => provisionService(deps, String(job.payload.serviceId), signal));
}
