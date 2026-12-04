import { eq } from "drizzle-orm";
import type { StoredFailure } from "@onenomad/schema/entities/deployment";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { DbOrTx } from "../db/client.ts";
import { app, appEvent, environment } from "../db/schema.ts";
import { publicReason } from "../deploy/failure-view.ts";

// What puts a row in `app_event` for the delivery job (deliver.ts) to send. cron.failed (cron/runner.ts) and backup.failed (backups/run.ts) write their own;
// the deploy and build jobs call `tryRecordDeployFailed` where they set a deployment `failed`, and the monitor (monitor.ts) writes app.down and app.recovered.

/** The first sentence of the diagnosis, without any quoted log line, cut to a length a chat message can carry. */
export function firstSentence(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  const end = /[.!?](\s|$)/.exec(one);
  const sentence = end ? one.slice(0, end.index + 1) : one;
  return sentence.length > 300 ? `${sentence.slice(0, 297)}...` : sentence;
}

/**
 * Records `deploy.failed` for a deployment that has just been set `failed`. Never throws: a notification must not fail a deployment.
 * `detail.deploymentId` is what the message links to; `kind` and `summary` are the diagnosis's kind and first sentence.
 */
export async function tryRecordDeployFailed(db: DbOrTx, d: { id: string; organisationId: string; appId: string; environmentId: string }, failure: StoredFailure): Promise<void> {
  try {
    const [a] = await db.select({ projectId: app.projectId }).from(app).where(eq(app.id, d.appId));
    if (!a) return;
    const [env] = await db.select({ kind: environment.kind }).from(environment).where(eq(environment.id, d.environmentId));
    await db.insert(appEvent).values({
      id: newId(idPrefixes.event), organisationId: d.organisationId, projectId: a.projectId, appId: d.appId, type: "deploy.failed", subjectId: d.id,
      detail: { deploymentId: d.id, environment: env?.kind ?? "production", kind: failure.kind, step: failure.step, summary: firstSentence(publicReason(failure)) },
    });
  } catch {
    // The deployment is already failed; losing its notification is the lesser harm.
  }
}
