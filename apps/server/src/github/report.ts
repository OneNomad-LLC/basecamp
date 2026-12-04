import type { DbOrTx } from "../db/client.ts";
import { enqueue } from "../jobs/queue.ts";

// Telling GitHub where a git deployment stands (task 2.10): a commit status for every one, and for a preview made for a pull
// request the one comment on it. The work is the `github_report` job (report.job.ts), which reads the deployment's state when it
// runs and says that, so a late or repeated job is harmless. This file is only the way to ask for one, from wherever a
// deployment's status changes (a git deployment is queued, goes live, fails or is cancelled).

export const REPORT_JOB_TYPE = "github_report";

export interface ReportableDeployment {
  id: string;
  organisationId: string;
  repository: string | null;
  commitSha: string | null;
}

/** Queues a report for a git deployment (nothing for an uploaded folder). Call it in the transaction of the change when there is one. */
export async function reportDeployment(db: DbOrTx, d: ReportableDeployment): Promise<void> {
  if (!d.repository || !d.commitSha) return;
  await enqueue(db, { organisationId: d.organisationId, type: REPORT_JOB_TYPE, payload: { deploymentId: d.id } });
}

/** `reportDeployment` after the change is committed: it never throws, because a deployment must not fail over a message to GitHub. */
export const tryReport = (db: DbOrTx, d: ReportableDeployment): Promise<void> => reportDeployment(db, d).catch(() => undefined);
