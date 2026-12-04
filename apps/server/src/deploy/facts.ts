import { and, eq, ne } from "drizzle-orm";
import { defaultBuildMemoryLimitMb, defaultBuildTimeoutMinutes, type StoredBuildSettings } from "@onenomad/schema/entities/app";
import type { DbOrTx } from "../db/client.ts";
import { app, deployment } from "../db/schema.ts";
import type { DiagnoseFacts } from "./diagnose.ts";

// The facts the build job and the deploy job both hand to `diagnose`, loaded in one place.

type AppRow = typeof app.$inferSelect;
type DeploymentRow = typeof deployment.$inferSelect;

/** What the app was configured to be when this deployment was built: the snapshot, else the app's current settings. */
export interface DeploySettings {
  port: number;
  healthCheckPath: string;
  cpuLimit: number;
  memoryLimitMb: number;
}

export function settingsOf(dep: Pick<DeploymentRow, "configSnapshot">, theApp: AppRow): DeploySettings {
  const s = dep.configSnapshot ?? {};
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  return {
    port: num(s.port, theApp.port),
    healthCheckPath: typeof s.healthCheckPath === "string" && s.healthCheckPath ? s.healthCheckPath : theApp.healthCheckPath,
    cpuLimit: num(s.cpuLimit, theApp.cpuLimit),
    memoryLimitMb: num(s.memoryLimitMb, theApp.memoryLimitMb),
  };
}

/** The framework the build detected (`planBuild`), as recorded in the snapshot. Only "nextjs" so far; nothing else gets framework-specific treatment. */
export function frameworkOf(dep: Pick<DeploymentRow, "configSnapshot">): "nextjs" | null {
  return dep.configSnapshot?.["framework"] === "nextjs" ? "nextjs" : null;
}

/** The limits one build ran under: the app's own settings, else the server's defaults. */
export interface BuildLimitSettings {
  memoryLimitMb: number;
  timeoutMinutes: number;
}

export function buildLimitsFor(settings: Pick<StoredBuildSettings, "buildMemoryLimitMb" | "buildTimeoutMinutes">): BuildLimitSettings {
  return {
    memoryLimitMb: settings.buildMemoryLimitMb ?? defaultBuildMemoryLimitMb,
    timeoutMinutes: settings.buildTimeoutMinutes ?? defaultBuildTimeoutMinutes,
  };
}

/** What a build ran under, as recorded in its snapshot (`buildLimits`), else what the app's settings give now. */
export function buildLimitsOf(dep: Pick<DeploymentRow, "configSnapshot">, theApp: AppRow): BuildLimitSettings {
  const now = buildLimitsFor(theApp.buildSettings);
  const s = dep.configSnapshot?.["buildLimits"];
  if (typeof s !== "object" || s === null) return now;
  const { memoryLimitMb, timeoutMinutes } = s as Record<string, unknown>;
  return {
    memoryLimitMb: typeof memoryLimitMb === "number" ? memoryLimitMb : now.memoryLimitMb,
    timeoutMinutes: typeof timeoutMinutes === "number" ? timeoutMinutes : now.timeoutMinutes,
  };
}

/** The deployment serving traffic in this environment other than `exceptId`, or null. */
export async function liveDeploymentId(db: DbOrTx, environmentId: string, exceptId: string): Promise<string | null> {
  const [live] = await db.select({ id: deployment.id }).from(deployment)
    .where(and(eq(deployment.environmentId, environmentId), eq(deployment.status, "live"), ne(deployment.id, exceptId)));
  return live?.id ?? null;
}

export type BaseFacts = Pick<DiagnoseFacts, "deploymentId" | "appSlug" | "port" | "memoryLimitMb" | "buildMemoryLimitMb" | "liveDeploymentId">;

/** Everything `diagnose` needs that does not depend on which step failed. */
export async function loadBaseFacts(db: DbOrTx, dep: DeploymentRow, theApp: AppRow): Promise<BaseFacts> {
  const settings = settingsOf(dep, theApp);
  return {
    deploymentId: dep.id,
    appSlug: theApp.slug,
    port: settings.port,
    memoryLimitMb: settings.memoryLimitMb,
    buildMemoryLimitMb: buildLimitsOf(dep, theApp).memoryLimitMb,
    liveDeploymentId: await liveDeploymentId(db, dep.environmentId, dep.id),
  };
}
