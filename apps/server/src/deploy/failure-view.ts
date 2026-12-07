import { brand } from "@onenomad/schema/brand";
import type { DeploymentFailure, StoredFailure } from "@onenomad/schema/entities/deployment";
import { LOG_HIDDEN } from "./diagnose.ts";

// A failure's log tail, and any reason that quotes a log line, are log content: they go only to a caller who may read logs
// (a person who is a member of the project, or a token with `logs:read`). Everyone else gets the rest of the diagnosis
// (kind, step, next action, command, what is still serving), an empty tail, and `logsHidden: true` so the empty tail is not
// mistaken for "the app printed nothing".

/** What stands in for a reason that was stored without its log-free form (a failure written by an older server). */
const fallbackReason = (f: StoredFailure) =>
  `The deployment failed at the "${f.step}" step. The reason quotes the log, which this caller may not read (it needs the logs:read scope).`;

/** The three fields of a failure that depend on who is asking. `logs` is whether the caller may read this deployment's logs. */
export function failureView(f: StoredFailure, logs: boolean): Pick<DeploymentFailure, "reason" | "lastLines" | "logsHidden"> {
  if (logs) return { reason: f.reason, lastLines: f.lastLines, logsHidden: false };
  const reason = f.reasonWithoutLog ?? (f.lastLines.length ? fallbackReason(f) : f.reason);
  // Only claim to have hidden something when something was: a cancel has no lines and nothing quoted.
  return { reason, lastLines: [], logsHidden: f.lastLines.length > 0 || reason !== f.reason };
}

/** The reason as told outside the server (GitHub, chat notifications): no log line, and no talk of scopes, which mean nothing there. */
export function publicReason(f: StoredFailure): string {
  if (f.reasonWithoutLog === undefined && f.lastLines.length) return `The deployment failed at the "${f.step}" step; its log in ${brand.productName} says why.`;
  return failureView(f, false).reason.replaceAll(LOG_HIDDEN, `(the line is in the deployment's log in ${brand.productName})`);
}
