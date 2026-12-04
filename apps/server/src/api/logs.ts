import { and, desc, eq } from "drizzle-orm";
import type { DeploymentStatus } from "@onenomad/schema/entities/deployment";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { containerName } from "../deploy/names.ts";
import { isFinal } from "../deploy/statuses.ts";
import { sleep } from "../sleep.ts";
import type { DbOrTx } from "../db/client.ts";
import { deployment, environment } from "../db/schema.ts";
import { inspectContainer } from "../docker/containers.ts";
import type { Registrar } from "../http/handle.ts";
import { closeLog, followLogs, followRuntimeLogs, logExpired, readLogs, readRuntimeLogs, toLogLine, type LogTarget } from "../logs/store.ts";
import { findProjectAndApp } from "../projects/lookup.ts";
import { findDeployment } from "./deployments.ts";

/** How often a stream looks at the deployment's status, and how long a finished deployment's job gets to close the log itself. */
const nd = brand.cliCommand;
const POLL_MS = 400;
const CLOSE_GRACE_MS = 1500;
const RUNTIME_TAIL = 200;

/** The contract's `end` reasons: a deployment that is or was live finished. */
const endReason = (s: DeploymentStatus): "finished" | "failed" | "cancelled" => (s === "failed" ? "failed" : s === "cancelled" ? "cancelled" : "finished");

let followers = 0;
/** Streams that are following something right now. Zero once every client has gone. For tests. */
export const openLogFollowers = (): number => followers;

const noRunningVersion = () =>
  new ApiException(apiError("conflict", { reason: "no_running_version" }, {
    message: "This app has no running version to read logs from.",
    hint: `Deploy it first, or read the log of a failed deployment with \`${nd} logs --deployment <id>\`.`,
  }));

/** Retention removes the log of an old deployment; the deployment, its status and its failure stay. Say so, rather than answer with an empty log. */
const logRemoved = (id: string) =>
  new ApiException(apiError("not_found", { reason: "log_removed" }, {
    message: "The log of this deployment was removed to save disk space.",
    hint: `Only the logs of recent deployments are kept. The deployment itself, its status and its failure are still there: \`${nd} deployments get ${id}\`.`,
  }));

export default (handle: Registrar) => {
  handle(routes.deploymentsLogs, async (ctx) => {
    const { db, config } = ctx.deps;
    const { dep, app } = await findDeployment(db, ctx.principal!.organisationId, ctx.params.deployment);
    await ctx.authorize({ organisationId: dep.organisationId, projectId: app.projectId });
    const { tail, since } = ctx.query;
    if (await logExpired({ dataDir: config.dataDir, deploymentId: dep.id })) throw logRemoved(dep.id);
    const records = await readLogs({ dataDir: config.dataDir, deploymentId: dep.id }, { tail, ...(since ? { since: new Date(since) } : {}) });
    return { lines: records.map(toLogLine) };
  });

  handle(routes.deploymentsLogsStream, async (ctx) => {
    const { db, config } = ctx.deps;
    const { dep, app } = await findDeployment(db, ctx.principal!.organisationId, ctx.params.deployment);
    await ctx.authorize({ organisationId: dep.organisationId, projectId: app.projectId });
    const target: LogTarget = { dataDir: config.dataDir, deploymentId: dep.id };
    if (await logExpired(target)) throw logRemoved(dep.id);
    const since = ctx.query.since ? new Date(ctx.query.since) : undefined;
    const read = async () => (await db.select({ status: deployment.status, steps: deployment.steps, finishedAt: deployment.finishedAt }).from(deployment).where(eq(deployment.id, dep.id)))[0];
    const statusOf = async () => (await read())?.status;

    const s = ctx.stream();
    followers++;
    // What a client has been told about the deployment: a `step` event for each step that changed and a `status` event when the status did.
    const told = new Map<string, string>();
    const publish = async () => {
      const now = await read();
      if (!now) return;
      const status = { status: now.status, finishedAt: now.finishedAt?.toISOString() ?? null };
      if (told.get("") !== JSON.stringify(status)) { told.set("", JSON.stringify(status)); s.send("status", status); }
      for (const step of now.steps) {
        if (told.get(step.name) !== JSON.stringify(step)) { told.set(step.name, JSON.stringify(step)); s.send("step", step); }
      }
    };
    try {
      await publish();
      // A deployment that already ended has a complete log: close it so the follow below delivers it and returns at once.
      // (A build that failed never reaches the deploy job, so nothing else closes its log.)
      if (isFinal(dep.status)) await closeLog(target);
      let following = true;
      const follow = followLogs(target, (r) => { s.send("log", toLogLine(r)); }, { ...(since ? { since } : {}), signal: s.signal })
        .finally(() => { following = false; });
      while (following && !s.signal.aborted) {
        await Promise.race([follow, sleep(POLL_MS, s.signal)]);
        if (!following || s.signal.aborted) break;
        await publish();
        const status = await statusOf();
        if (status && isFinal(status)) {
          // The job that ended it normally closes the log a moment later; if it never does, we do.
          await Promise.race([follow, sleep(CLOSE_GRACE_MS, s.signal)]);
          if (following && !s.signal.aborted) await closeLog(target);
        }
      }
      await follow;
      if (s.signal.aborted) return; // the client left: nothing more to say
      await publish();
      const final = await statusOf();
      if (final) s.send("end", { reason: endReason(final) });
    } finally {
      followers--;
    }
  });

  handle(routes.appsLogs, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    const name = await liveContainer(ctx.deps.db, app.id);
    const { tail, since } = ctx.query;
    const records = await readRuntimeLogs(name, { tail, ...(since ? { since: new Date(since) } : {}) });
    return { lines: records.map(toLogLine) };
  });

  handle(routes.appsLogsStream, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
    const name = await liveContainer(db, app.id);
    const since = ctx.query.since ? new Date(ctx.query.since) : undefined;

    const s = ctx.stream();
    followers++;
    try {
      await followRuntimeLogs(name, (r) => { s.send("log", toLogLine(r)); }, { ...(since ? { since } : { tail: RUNTIME_TAIL }), signal: s.signal });
      // The follow ends when the container exits or the client leaves.
      if (!s.signal.aborted) s.send("end", { reason: "finished" });
    } finally {
      followers--;
    }
  });
};

/** The name of the container serving the app's live deployment, or the "nothing running" conflict. */
async function liveContainer(db: DbOrTx, appId: string): Promise<string> {
  const [live] = await db.select({ id: deployment.id }).from(deployment).innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(eq(deployment.appId, appId), eq(deployment.status, "live"), eq(environment.kind, "production"))).orderBy(desc(deployment.createdAt)).limit(1);
  if (!live) throw noRunningVersion();
  const name = containerName(live.id);
  if (!(await inspectContainer(name))) throw noRunningVersion();
  return name;
}
