import { eq } from "drizzle-orm";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { Db } from "../db/client.ts";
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
 */
export function createContextResolver(db: Db, key: Buffer): (deploymentId: string) => LineContext | null | Promise<LineContext | null> {
  const kept = new Map<string, LineContext>();
  const asking = new Map<string, Promise<LineContext | null>>();
  async function load(id: string): Promise<LineContext | null> {
    const [r] = await db.select({
      organisationId: deployment.organisationId, snapshot: deployment.envSnapshot, app: app.slug, projectId: project.id, project: project.slug, environment: environment.kind,
    }).from(deployment).innerJoin(app, eq(app.id, deployment.appId)).innerJoin(project, eq(project.id, app.projectId)).innerJoin(environment, eq(environment.id, deployment.environmentId)).where(eq(deployment.id, id));
    if (!r) return null;
    let secrets: string[] = [];
    try { secrets = secretValues(varsOfSnapshot(r.snapshot, key)); } catch { /* an unreadable snapshot: the lines go out unmasked only if the app prints a secret it was never given a name for; the build log is masked at the store */ }
    const ctx: LineContext = { organisationId: r.organisationId, projectId: r.projectId, project: r.project, app: r.app, environment: r.environment, deploymentId: id, secrets };
    if (kept.size >= KEEP) kept.delete(kept.keys().next().value!);
    kept.set(id, ctx);
    return ctx;
  }
  return (id) => {
    const known = kept.get(id);
    if (known) return known;
    let p = asking.get(id);
    if (!p) { p = load(id).catch(() => null).finally(() => asking.delete(id)); asking.set(id, p); }
    return p;
  };
}
