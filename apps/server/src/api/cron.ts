import { randomBytes } from "node:crypto";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { CRON_SECRET_ENV, cronLimits, cronSecretNote, type CronJob } from "@onenomad/schema/entities/cron";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { loadActorLabels } from "../auth/actors.ts";
import type { Principal } from "../auth/authorize.ts";
import { decrypt, encrypt } from "../crypto.ts";
import { afterCursor, pageOfRows } from "../db/paging.ts";
import { cronJob, cronRun, cronSecret, envVar } from "../db/schema.ts";
import { isValidTimeZone, nextRun, parseSchedule, ScheduleError } from "../cron/schedule.ts";
import { liveTarget, startRun } from "../cron/runner.ts";
import { toCronJob, toCronRun, type CronJobRow } from "../cron/view.ts";
import { validationFailed, type Issue } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProjectAndApp } from "../projects/lookup.ts";

type CronRoute = typeof routes.cronList | typeof routes.cronCreate | typeof routes.cronUpdate | typeof routes.cronDelete | typeof routes.cronRun
  | typeof routes.cronRuns | typeof routes.cronSecretGet | typeof routes.cronSecretRotate;

/** The app and the caller. Authorises before anything is read or written. */
async function open(ctx: Ctx<CronRoute>) {
  const { project: proj, app } = await findProjectAndApp(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
  const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
  return { proj, app, principal };
}

const actorOf = (p: Principal) => ({ actorType: p.kind === "token" ? "token" as const : "user" as const, actorUserId: p.userId, actorTokenId: p.kind === "token" ? p.tokenId : null });
const notFound = () => new ApiException(apiError("not_found"));
const newSecret = () => `cron_${randomBytes(32).toString("base64url")}`;

/** A schedule and zone that parse and that run sometime: or the issues, as the request's. */
function scheduleIssues(schedule: string, timeZone: string, now: Date): Issue[] {
  if (!isValidTimeZone(timeZone)) return [{ in: "body", path: "timeZone", message: `"${timeZone}" is not a time zone this server knows. Use an IANA name such as Europe/London, or UTC.` }];
  try {
    parseSchedule(schedule);
    if (!nextRun(schedule, timeZone, now)) return [{ in: "body", path: "schedule", message: "That schedule never runs: no day in the next eight years matches it." }];
    return [];
  } catch (e) {
    if (e instanceof ScheduleError) return [{ in: "body", path: "schedule", message: e.message }];
    throw e;
  }
}

/** Says so when the live version does not hold the secret yet (the app's first job, or a rotation): the calls are skipped until a deploy. */
async function secretNote(ctx: Ctx<CronRoute>, appId: string): Promise<string | null> {
  const { live, secret } = await liveTarget(ctx.deps.db, ctx.deps.key, appId);
  return live && !secret ? `The running version has no ${CRON_SECRET_ENV} yet, so this job's calls are skipped until the app is deployed again.` : null;
}

async function findJob(ctx: Ctx<typeof routes.cronUpdate | typeof routes.cronDelete | typeof routes.cronRun | typeof routes.cronRuns>, appId: string): Promise<CronJobRow> {
  const [row] = await ctx.deps.db.select().from(cronJob).where(and(eq(cronJob.id, ctx.params.job), eq(cronJob.appId, appId)));
  if (!row) throw notFound();
  return row;
}

async function view(ctx: Ctx<CronRoute>, rows: CronJobRow[]): Promise<CronJob[]> {
  if (rows.length === 0) return [];
  const { db } = ctx.deps;
  const latest = await db.selectDistinctOn([cronRun.jobId]).from(cronRun).where(inArray(cronRun.jobId, rows.map((r) => r.id)))
    .orderBy(cronRun.jobId, desc(cronRun.createdAt), desc(cronRun.id));
  const byJob = new Map(latest.map((r) => [r.jobId, r]));
  const labels = await loadActorLabels(db, rows);
  return rows.map((r) => toCronJob(r, byJob.get(r.id), labels));
}

const runnerOf = (ctx: Ctx<CronRoute>) => ({ db: ctx.deps.db, key: ctx.deps.key, clock: ctx.deps.clock, ...(ctx.deps.log ? { log: ctx.deps.log } : {}) });

export default (handle: Registrar) => {
  handle(routes.cronList, async (ctx) => {
    const { app } = await open(ctx);
    const rows = await ctx.deps.db.select().from(cronJob).where(eq(cronJob.appId, app.id)).orderBy(cronJob.createdAt, cronJob.id);
    return { items: await view(ctx, rows), limit: cronLimits.jobsPerApp };
  });

  handle(routes.cronCreate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const { schedule, timeZone, path, enabled, timeoutSeconds } = ctx.body;
    const now = clock();
    const issues = scheduleIssues(schedule, timeZone, now);
    if (issues.length) throw validationFailed(issues);
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(cronJob).where(eq(cronJob.appId, app.id));
    if (n >= cronLimits.jobsPerApp) {
      throw new ApiException(apiError("conflict", { reason: "too_many_cron_jobs", limit: cronLimits.jobsPerApp }, {
        message: `This app already has ${n} cron jobs, the most it can have.`, hint: "Delete one you no longer need, or fold two schedules into one path.",
      }));
    }
    const where = `${proj.slug}/${app.slug}`;
    const [hasSecret] = await db.select({ appId: cronSecret.appId }).from(cronSecret).where(eq(cronSecret.appId, app.id));
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would add a cron job to ${where}: ${schedule} (${timeZone}) calling ${path}.`,
        wouldDo: [
          { action: "create cron job", target: `${where} ${path}`, detail: { schedule, timeZone, enabled, nextRunAt: enabled ? nextRun(schedule, timeZone, now)!.toISOString() : null } },
          ...(hasSecret ? [] : [{ action: `create the app's ${CRON_SECRET_ENV}`, target: where }]),
        ],
        warnings: hasSecret ? [] : [cronSecretNote],
      });
    }
    const id = newId(idPrefixes.cronJob);
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(cronJob).values({
        id, organisationId: app.organisationId, appId: app.id, schedule, timeZone, path, enabled, timeoutSeconds, source: "api",
        nextRunAt: enabled ? nextRun(schedule, timeZone, now) : null, createdAt: now, updatedAt: now, ...actorOf(principal),
      }).returning();
      await tx.insert(cronSecret).values({ appId: app.id, organisationId: app.organisationId, secret: encrypt(newSecret(), ctx.deps.key), createdAt: now }).onConflictDoNothing();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.cronCreate!, target: { type: "cron_job", id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { app: app.slug, project: proj.slug, schedule, timeZone, path, enabled },
      });
      return created!;
    });
    const [job] = await view(ctx, [row]);
    return { ...job!, note: await secretNote(ctx, app.id) };
  });

  handle(routes.cronUpdate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findJob(ctx, app.id);
    const now = clock();
    const b = ctx.body;
    const merged = { schedule: b.schedule ?? row.schedule, timeZone: b.timeZone ?? row.timeZone, path: b.path ?? row.path, enabled: b.enabled ?? row.enabled, timeoutSeconds: b.timeoutSeconds ?? row.timeoutSeconds };
    const timingChanged = b.schedule !== undefined || b.timeZone !== undefined || b.enabled !== undefined;
    if (b.schedule !== undefined || b.timeZone !== undefined) {
      const issues = scheduleIssues(merged.schedule, merged.timeZone, now);
      if (issues.length) throw validationFailed(issues);
    }
    const changed = (Object.keys(b) as (keyof typeof b)[]).filter((k) => b[k] !== undefined && b[k] !== row[k]);
    const where = `${proj.slug}/${app.slug}`;
    // The next run is worked out from now whenever the timing is touched, and kept when only the path or timeout changes.
    const nextRunAt = timingChanged ? (merged.enabled ? nextRun(merged.schedule, merged.timeZone, now) : null) : row.nextRunAt;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would change the cron job ${row.id} of ${where}${changed.length ? `: ${changed.join(", ")}` : " (nothing differs)"}.`,
        wouldDo: [{ action: "update cron job", target: `${where} ${row.id}`, detail: { ...merged, nextRunAt: nextRunAt?.toISOString() ?? null } }],
        warnings: [],
      });
    }
    const saved = await db.transaction(async (tx) => {
      const [u] = await tx.update(cronJob).set({ ...merged, nextRunAt, updatedAt: now, ...actorOf(principal) }).where(eq(cronJob.id, row.id)).returning();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.cronUpdate!, target: { type: "cron_job", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { app: app.slug, project: proj.slug, changed, schedule: merged.schedule, timeZone: merged.timeZone, path: merged.path, enabled: merged.enabled },
      });
      return u!;
    });
    const [job] = await view(ctx, [saved]);
    return { ...job!, note: await secretNote(ctx, app.id) };
  });

  handle(routes.cronDelete, async (ctx) => {
    const { db } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findJob(ctx, app.id);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would delete the cron job ${row.id} (${row.schedule}, ${row.path}) of ${proj.slug}/${app.slug} and its run history.`,
        wouldDo: [{ action: "delete cron job", target: `${proj.slug}/${app.slug} ${row.id}`, detail: { schedule: row.schedule, path: row.path } }],
        warnings: ["A call already in progress is not stopped."],
      });
    }
    await db.transaction(async (tx) => {
      await tx.delete(cronJob).where(eq(cronJob.id, row.id));
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.cronDelete!, target: { type: "cron_job", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { app: app.slug, project: proj.slug, schedule: row.schedule, path: row.path },
      });
    });
    return { id: row.id as CronJob["id"], deleted: true as const };
  });

  handle(routes.cronRun, async (ctx) => {
    const { proj, app, principal } = await open(ctx);
    const row = await findJob(ctx, app.id);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would call ${row.path} on the live version of ${proj.slug}/${app.slug} now.`,
        wouldDo: [{ action: "call cron path", target: `${proj.slug}/${app.slug} ${row.path}`, detail: { method: "GET", timeoutSeconds: row.timeoutSeconds } }],
        warnings: ["If the previous run is still going, or the app has no live version, the run is recorded as skipped and nothing is called."],
      });
    }
    const now = ctx.deps.clock();
    const { run } = await startRun(runnerOf(ctx), row, now, "manual");
    await recordAudit(ctx.deps.db, {
      by: principal, action: routeAuditAction.cronRun!, target: { type: "cron_job", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
      detail: { app: app.slug, project: proj.slug, path: row.path, runId: run.id, outcome: run.outcome },
    });
    return toCronRun(run);
  });

  handle(routes.cronRuns, async (ctx) => {
    const { db } = ctx.deps;
    const { app } = await open(ctx);
    const row = await findJob(ctx, app.id);
    const rows = await db.select().from(cronRun).where(and(eq(cronRun.jobId, row.id), afterCursor(cronRun.createdAt, cronRun.id, ctx.query.cursor)))
      .orderBy(desc(cronRun.createdAt), desc(cronRun.id)).limit(ctx.query.limit + 1);
    return pageOfRows(rows, ctx.query.limit, toCronRun);
  });

  const secretView = async (ctx: Ctx<CronRoute>, appId: string, plain: string) => {
    const [own] = await ctx.deps.db.select({ id: envVar.id }).from(envVar).where(and(eq(envVar.appId, appId), eq(envVar.kind, "production"), eq(envVar.key, CRON_SECRET_ENV)));
    return {
      secret: plain, overriddenByVariable: !!own,
      note: own ? `This app has its own ${CRON_SECRET_ENV} variable for production. That value reaches the app and is the one the platform sends; this secret is not used.` : cronSecretNote,
    };
  };

  handle(routes.cronSecretGet, async (ctx) => {
    const { db } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const [row] = await db.select().from(cronSecret).where(eq(cronSecret.appId, app.id));
    if (!row) throw notFound(); // no job has been made yet
    // Showing a secret is recorded; the value never is.
    await recordAudit(db, { by: principal, action: routeAuditAction.cronSecretGet!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip, detail: { app: app.slug, project: proj.slug } });
    return secretView(ctx, app.id, decrypt(row.secret, ctx.deps.key));
  });

  handle(routes.cronSecretRotate, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const where = `${proj.slug}/${app.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would make a new cron secret for ${where}.`,
        wouldDo: [{ action: "rotate cron secret", target: where }],
        warnings: [cronSecretNote],
      });
    }
    const plain = newSecret();
    const now = clock();
    await db.transaction(async (tx) => {
      await tx.insert(cronSecret).values({ appId: app.id, organisationId: app.organisationId, secret: encrypt(plain, ctx.deps.key), createdAt: now, rotatedAt: now })
        .onConflictDoUpdate({ target: cronSecret.appId, set: { secret: encrypt(plain, ctx.deps.key), rotatedAt: now } });
      await recordAudit(tx, { by: principal, action: routeAuditAction.cronSecretRotate!, target: { type: "app", id: app.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip, detail: { app: app.slug, project: proj.slug } });
    });
    return secretView(ctx, app.id, plain);
  });
};
