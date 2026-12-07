import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { and, count, eq } from "drizzle-orm";
import { cronLimits, cronPathSchema } from "@onenomad/schema/entities/cron";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { cronJob } from "../db/schema.ts";
import { nextRun, parseSchedule, ScheduleError } from "./schedule.ts";

// `vercel.json` crons (task 5.5): `{ "crons": [{ "path": "/api/x", "schedule": "0 5 * * *" }] }` at the build's root directory.
// A build reads and checks them and keeps the valid ones on the deployment (`configSnapshot.vercelCrons`); the deploy job calls
// syncVercelCrons when a production deployment goes live. Vercel's crons run in UTC, so these jobs do too.

export interface VercelCron { path: string; schedule: string }

/** Checked entries, and what to tell the log about the rest. `crons` is null when the file could not be read as JSON: then nothing is changed. */
export interface VercelCrons { crons: VercelCron[] | null; warnings: string[] }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The entries of a `vercel.json` text that can run. A bad entry is a warning, never an error. */
export function parseVercelCrons(text: string, now: Date): VercelCrons {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { crons: null, warnings: ["vercel.json is not valid JSON, so its crons were not read and the app's cron jobs from vercel.json are unchanged."] }; }
  const list = isRecord(json) ? json["crons"] : undefined;
  if (list === undefined) return { crons: [], warnings: [] };
  if (!Array.isArray(list)) return { crons: [], warnings: ['vercel.json: "crons" must be a list of { "path", "schedule" }, so it was ignored.'] };
  const crons: VercelCron[] = [];
  const warnings: string[] = [];
  list.forEach((entry, i) => {
    const label = `vercel.json crons[${i}]`;
    if (!isRecord(entry) || typeof entry["path"] !== "string" || typeof entry["schedule"] !== "string") {
      warnings.push(`${label} needs a "path" and a "schedule", both text, so it was skipped.`);
      return;
    }
    const path = entry["path"];
    const schedule = entry["schedule"].trim();
    const badPath = cronPathSchema.safeParse(path);
    if (!badPath.success) { warnings.push(`${label} has the path "${path}", which cannot be called (${badPath.error.issues[0]?.message ?? "invalid"}), so it was skipped.`); return; }
    try {
      parseSchedule(schedule);
      if (!nextRun(schedule, "UTC", now)) { warnings.push(`${label} has the schedule "${schedule}", which never runs, so it was skipped.`); return; }
    } catch (e) {
      if (!(e instanceof ScheduleError)) throw e;
      warnings.push(`${label} has the schedule "${schedule}": ${e.message} It was skipped.`);
      return;
    }
    if (crons.some((c) => c.path === path && c.schedule === schedule)) { warnings.push(`${label} repeats an entry above, so it was skipped.`); return; }
    crons.push({ path, schedule });
  });
  return { crons, warnings };
}

/** Reads `vercel.json` from the build's root directory. No file means no crons (so jobs from an earlier one are removed). */
export async function readVercelCrons(root: string, now: Date): Promise<VercelCrons> {
  const text = await readFile(join(root, "vercel.json"), "utf8").catch(() => null);
  return text === null ? { crons: [], warnings: [] } : parseVercelCrons(text, now);
}

/** The crons a deployment's build kept, or null when it kept none to apply (built before this, or a vercel.json that could not be read). */
export function storedVercelCrons(snapshot: Record<string, unknown> | null): VercelCron[] | null {
  const v = snapshot?.["vercelCrons"];
  return Array.isArray(v) ? (v as VercelCron[]) : null;
}

interface Target { appId: string; organisationId: string; actorType: "user" | "token"; actorUserId: string | null; actorTokenId: string | null }

/**
 * Brings the app's `source: "vercel.json"` jobs in line with `crons`: a job with the same path and schedule stays as it is (a person may have
 * turned it off); a job left over whose path is still listed gets the new schedule; new entries become jobs with Vercel's 300 s ceiling (set on insert only, so a timeout a person changed is never overwritten); jobs no longer listed are removed.
 * Jobs from the API are never read or touched. Returns what to say in the deployment log.
 */
export async function syncVercelCrons(db: DbOrTx, target: Target, crons: readonly VercelCron[], now: Date): Promise<string[]> {
  const notes: string[] = [];
  await db.transaction(async (tx) => {
    const own = await tx.select().from(cronJob).where(and(eq(cronJob.appId, target.appId), eq(cronJob.source, "vercel.json"))).orderBy(cronJob.createdAt, cronJob.id);
    const wanted = [...crons];
    const spare = own.filter((j) => {
      const at = wanted.findIndex((c) => c.path === j.path && c.schedule === j.schedule && j.timeZone === "UTC");
      if (at < 0) return true;
      wanted.splice(at, 1);
      return false;
    });
    let changed = 0;
    for (const job of [...spare]) {
      const at = wanted.findIndex((c) => c.path === job.path);
      if (at < 0) continue;
      const c = wanted.splice(at, 1)[0]!;
      spare.splice(spare.indexOf(job), 1);
      await tx.update(cronJob).set({ schedule: c.schedule, timeZone: "UTC", nextRunAt: job.enabled ? nextRun(c.schedule, "UTC", now) : null, updatedAt: now, actorType: target.actorType, actorUserId: target.actorUserId, actorTokenId: target.actorTokenId }).where(eq(cronJob.id, job.id));
      changed++;
    }
    let removed = 0;
    for (const job of spare) { await tx.delete(cronJob).where(eq(cronJob.id, job.id)); removed++; }
    let created = 0;
    const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(cronJob).where(eq(cronJob.appId, target.appId));
    let total = n;
    for (const c of wanted) {
      if (total >= cronLimits.jobsPerApp) {
        notes.push(`Warning: the cron job for ${c.path} (${c.schedule}) was not created: this app already has ${cronLimits.jobsPerApp} cron jobs, the most it can have.`);
        continue;
      }
      await tx.insert(cronJob).values({
        id: newId(idPrefixes.cronJob), organisationId: target.organisationId, appId: target.appId, schedule: c.schedule, timeZone: "UTC", path: c.path, enabled: true,
        source: "vercel.json", timeoutSeconds: cronLimits.timeoutMaxSeconds, nextRunAt: nextRun(c.schedule, "UTC", now), createdAt: now, updatedAt: now,
        actorType: target.actorType, actorUserId: target.actorUserId, actorTokenId: target.actorTokenId,
      });
      total++;
      created++;
    }
    if (created + changed + removed > 0) notes.unshift(`Cron jobs from vercel.json: ${created} added, ${changed} changed, ${removed} removed.`);
  });
  return notes;
}
