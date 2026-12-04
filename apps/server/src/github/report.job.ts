import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import type { StoredFailure } from "@onenomad/schema/entities/deployment";
import { app, deployment, environment, gitInstallation } from "../db/schema.ts";
import { failureView } from "../deploy/failure-view.ts";
import type { Deps } from "../http/deps.ts";
import { registerHandler, type JobInfo } from "../jobs/queue.ts";
import { reasonOf } from "../logger.ts";
import { environmentUrl } from "../projects/address.ts";
import { sleep } from "../sleep.ts";
import { GithubError, githubClient } from "./client.ts";
import { markerOf, upsertPullRequestComment } from "./pr-comment.ts";
import { REPORT_JOB_TYPE } from "./report.ts";
import { githubSourceOf, repoPath } from "./source.ts";

// Says where a git deployment stands: a commit status for every one, and for a preview made for a pull request the one comment on it.
// It reads the deployment when it runs and reports that, so the jobs queued at each change (report.ts) may run late or twice.
// A GitHub that does not answer, or refuses, is logged (status and message only) and tried once more; it never fails anything.

const RETRY_AFTER_MS = 1_000;
const DESCRIPTION_MAX = 140; // GitHub's limit for a status description

export default function registerReportJob(deps: Deps): void {
  registerHandler(REPORT_JOB_TYPE, (job) => runReport(deps, job));
}

type StatusState = "pending" | "success" | "failure" | "error";
export interface Standing { state: StatusState; description: string; text: string }

const firstSentence = (s: string) => (/^.*?[.!?](?=\s|$)/.exec(s.replace(/\s+/g, " ").trim())?.[0] ?? s).trim();
const cut = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** What GitHub is told for a deployment in this state; null for one that says nothing new (superseded after serving). */
export function standingOf(dep: { status: string; failure: StoredFailure | null; steps: { name: string; status: string }[] }): Standing | null {
  switch (dep.status) {
    case "queued": return { state: "pending", description: "Waiting to build", text: "Waiting to build" };
    case "building": return { state: "pending", description: "Building", text: "Building" };
    case "starting": case "checking": return { state: "pending", description: "Starting the new version", text: "Starting" };
    case "live": return { state: "success", description: "Live", text: "Live" };
    case "failed": {
      // For GitHub, which can be public: the reason without any line of the build's output.
      const reason = dep.failure ? firstSentence(failureView(dep.failure, false).reason) : "The deployment failed.";
      const kind = dep.failure?.kind ? `${dep.failure.kind}: ` : "";
      return { state: "failure", description: cut(`${kind}${reason}`, DESCRIPTION_MAX), text: `Failed. ${reason}` };
    }
    case "cancelled": return { state: "error", description: "Cancelled", text: "Cancelled" };
    case "superseded":
      return dep.steps.some((s) => s.name === "switch_traffic" && s.status === "skipped")
        ? { state: "error", description: "A newer deployment was already live", text: "Not deployed: a newer deployment was already live" }
        : null;
    default: return null;
  }
}

/** Twice, a second apart; the last failure is logged and ends it quietly. */
export async function tryTwice(deps: Pick<Deps, "log">, what: string, subject: string, run: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await run();
      return;
    } catch (e) {
      const status = e instanceof GithubError ? e.githubStatus : undefined;
      deps.log?.warn({ subject, what, attempt, status, reason: reasonOf(e) }, "GitHub could not be told how a deployment stands");
      if (attempt === 1) await sleep(RETRY_AFTER_MS);
    }
  }
}

/** Never throws. */
export async function runReport(deps: Deps, job: Pick<JobInfo, "payload">): Promise<void> {
  try {
    await report(deps, job);
  } catch (e) {
    deps.log?.warn({ reason: reasonOf(e) }, "A report to GitHub could not be made");
  }
}

async function report(deps: Deps, job: Pick<JobInfo, "payload">): Promise<void> {
  const { db } = deps;
  const deploymentId = job.payload.deploymentId;
  if (typeof deploymentId !== "string") return;
  const [dep] = await db.select().from(deployment).where(eq(deployment.id, deploymentId));
  if (!dep?.repository || !dep.commitSha) return;
  const [[env], [theApp]] = await Promise.all([db.select().from(environment).where(eq(environment.id, dep.environmentId)), db.select().from(app).where(eq(app.id, dep.appId))]);
  const source = theApp && githubSourceOf(theApp);
  if (!env || !source) return;
  const [removed] = await db.select({ removedAt: gitInstallation.removedAt }).from(gitInstallation).where(eq(gitInstallation.installationId, source.installationId));
  if (removed?.removedAt) return; // the app is gone from GitHub's side: nothing can be said there

  const standing = standingOf(dep);
  if (!standing) return;
  const url = dep.status === "live" ? await environmentUrl(db, deps.config, { appId: dep.appId, environmentId: dep.environmentId }) : null;
  const gh = await githubClient(deps, dep.organisationId);
  const kind = env.kind === "preview" ? "preview" : "production";

  await tryTwice(deps, "status", deploymentId, () => gh.installation(source.installationId, "POST", `${repoPath(dep.repository!)}/statuses/${dep.commitSha}`, {
    body: { state: standing.state, context: `${brand.productName}/${kind}`, description: standing.description, ...(url ? { target_url: url } : {}) },
  }));

  if (kind === "preview" && env.pullRequestNumber !== null) {
    const body = commentBody({ appId: theApp.id, standing, url, sha: dep.commitSha, message: dep.commitMessage });
    await tryTwice(deps, "comment", deploymentId, () => upsertPullRequestComment(gh, source.installationId, dep.repository!, env.pullRequestNumber!, markerOf(theApp.id), body));
  }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const inCode = (s: string) => `\`${s.replaceAll("`", "'")}\``;

/** The comment a pull request shows: the preview's address, the commit and the status, under the marker the comment is found by. */
export function commentBody(c: { appId: string; standing: Standing; url: string | null; sha: string; message: string | null }): string {
  return [
    markerOf(c.appId),
    `### ${brand.productName} preview`,
    "",
    `**Status:** ${c.standing.text}`,
    ...(c.url ? [`**Preview:** ${c.url}`] : []),
    `**Commit:** ${inCode(c.sha.slice(0, 7))}${c.message ? ` ${inCode(oneLine(c.message).slice(0, 100))}` : ""}`, // in code, so an @name in a message mentions nobody
  ].join("\n");
}
