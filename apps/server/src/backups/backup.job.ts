import type { Deps } from "../http/deps.ts";
import { registerHandler } from "../jobs/queue.ts";
import { BACKUP_JOB_TYPE, runBackup } from "./run.ts";

// One queued backup, taken to its end. The queue's group limit (see main.ts) keeps dumps one at a time: they are disk and memory heavy, and the
// platform has to idle well inside 4 GB. A failed dump is recorded on the backup's row, not as a failed job.
export default function registerBackupJob(deps: Deps): void {
  registerHandler(BACKUP_JOB_TYPE, (job, signal) => runBackup(deps, String(job.payload.backupId), signal));
}
