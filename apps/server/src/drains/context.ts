import { eq } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { Db } from "../db/client.ts";
import { warnLimited, type Logger } from "../logger.ts";
import { app, deployment, environment, project } from "../db/schema.ts";
import { secretValues, varsOfSnapshot } from "../projects/env-vars.ts";

/** What a deployment's lines are labelled with, and the secret values of its variables (masked out of a running app's output before it is sent). */
export interface LineContext {
  organisationId: string;
  projectId: string;
  project: string;
  app: string;
  environment: EnvironmentKind;
  deploymentId: string;
  secrets: string[];
}

const KEEP = 500;

/**
 * Which project, app and environment a deployment belongs to. A deployment never changes these, so an answer is kept (the 500 most recent deployments
 * with lines); a deployment that is not there (deleted) answers null and is asked again next time.
 * A deployment whose variables cannot be read (the install key was replaced) answers null too, for good: without its secret values its lines cannot be masked, so none of them
 * may go to a third party. That is said once (a warning), not per line.
 */
export function createContextResolver(db: Db, key: Buffer, log?: Pick<Logger, "warn">): (deploymentId: string) => LineContext | null | Promise<LineContext | null> {
  const kept = new Map<string, LineContext>();
  const asking = new Map<string, Promise<LineContext | null>>();
  const unreadable = new Set<string>();
  async function load(id: string): Promise<LineContext | null> {
    const [r] = await db.select({
      organisationId: deployment.organisationId, snapshot: deployment.envSnapshot, app: app.slug, projectId: project.id, project: project.slug, environment: environment.kind,
    }).from(deployment).innerJoin(app, eq(app.id, deployment.appId)).innerJoin(project, eq(project.id, app.projectId)).innerJoin(environment, eq(environment.id, deployment.environmentId)).where(eq(deployment.id, id));
    if (!r) return null;
    let secrets: string[];
    try { secrets = secretValues(varsOfSnapshot(r.snapshot, key)); } catch (e) {
      if (unreadable.size >= KEEP) unreadable.delete(unreadable.values().next().value!);
      unreadable.add(id);
      warnLimited(log, `drain-secrets:${id}`, e, "A deployment's variables could not be read, so none of its log lines are sent to log drains (they could not be masked); the install key may have been replaced.", { deploymentId: id }, Infinity);
      return null;
    }
    const ctx: LineContext = { organisationId: r.organisationId, projectId: r.projectId, project: r.project, app: r.app, environment: r.environment, deploymentId: id, secrets };
    if (kept.size >= KEEP) kept.delete(kept.keys().next().value!);
    kept.set(id, ctx);
    return ctx;
  }
  return (id) => {
    const known = kept.get(id);
    if (known) return known;
    if (unreadable.has(id)) return null;
    let p = asking.get(id);
    if (!p) { p = load(id).catch((e: unknown) => { warnLimited(log, "drain-context", e, "A log drain could not look up the deployment a line belongs to; the line is not sent."); return null; }).finally(() => asking.delete(id)); asking.set(id, p); }
    return p;
  };
}
