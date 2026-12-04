import type { CronJob, CronRun } from "@onenomad/schema/entities/cron";
import type { ActorLabels } from "../auth/actors.ts";
import { toActor } from "../auth/actors.ts";
import type { cronJob, cronRun } from "../db/schema.ts";

export type CronJobRow = typeof cronJob.$inferSelect;
export type CronRunRow = typeof cronRun.$inferSelect;

export const toCronRun = (r: CronRunRow): CronRun => ({
  id: r.id as CronRun["id"], jobId: r.jobId as CronRun["jobId"],
  scheduledFor: r.scheduledFor.toISOString(), startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null,
  durationMs: r.durationMs, statusCode: r.statusCode, outcome: r.outcome, error: r.error, trigger: r.trigger,
});

export const toCronJob = (r: CronJobRow, lastRun: CronRunRow | undefined, labels: ActorLabels): CronJob => ({
  id: r.id as CronJob["id"], appId: r.appId as CronJob["appId"], schedule: r.schedule, timeZone: r.timeZone, path: r.path, enabled: r.enabled,
  source: r.source, timeoutSeconds: r.timeoutSeconds, nextRunAt: r.enabled ? r.nextRunAt?.toISOString() ?? null : null,
  lastRun: lastRun ? toCronRun(lastRun) : null,
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(), updatedBy: toActor(r, labels),
});
