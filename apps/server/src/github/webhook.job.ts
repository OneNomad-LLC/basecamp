import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { brand } from "@onenomad/schema/brand";
import { previewBranchAllowed } from "@onenomad/schema/entities/app";
import { ApiException } from "@onenomad/schema/errors";
import { recordAudit, serverOrigin, type ServerOrigin } from "../audit.ts";
import { app, deployment, domain, environment, gitInstallation, project, user } from "../db/schema.ts";
import { IN_PROGRESS } from "../deploy/statuses.ts";
import type { Deps } from "../http/deps.ts";
import { registerHandler, type JobInfo } from "../jobs/queue.ts";
import { reasonOf } from "../logger.ts";
import type { AppRow } from "../projects/lookup.ts";
import { ensurePreviewEnvironment, removePreview } from "../projects/previews.ts";
import { GithubError, githubClient } from "./client.ts";
import { markerOf, upsertPullRequestComment } from "./pr-comment.ts";
import { tryTwice } from "./report.job.ts";
import { deployFromGit } from "./source.ts";

// What a verified webhook delivery does (task 2.10). The route (webhooks.ts) only records the delivery and queues this job, so GitHub is
// answered at once and a slow `git fetch` or build is never waited for.
//
//   push to an app's production branch     deploy production at the commit pushed, unless it is live or already on its way, or the app's
//                                          deployOnPush is off
//   push to another branch                 the same, to that branch's preview (made if it is not there), when the app's preview branches allow
//                                          the branch, or the branch has a domain (a domain always deploys, whatever the setting says)
//   push that deletes a branch             remove that branch's preview, as a closed pull request does
//   pull_request opened, reopened, sync.   make the branch's preview if it is not there and deploy the pull request's head to it
//   pull_request closed                    remove the preview (merged or not)
//   installation created                   refresh an installation already recorded (never records one: the setup page does)
//   installation deleted                   mark a recorded installation removed
//
// A branch that has a pull request and a push is built once per commit, whichever event comes first (`alreadyOnItsWay`). Everything started here is done by the server itself (`serverOrigin`), and the audit event says
// who pushed, from GitHub's own sender.

export const WEBHOOK_JOB_TYPE = "github_webhook";

const base = { delivery: z.string(), organisationId: z.string(), installationId: z.number().int(), sender: z.string().nullable() };
export const webhookJobPayloadSchema = z.discriminatedUnion("event", [
  z.object({ ...base, event: z.literal("push"), repositoryId: z.number().int(), repository: z.string(), ref: z.string(), after: z.string(), deleted: z.boolean() }),
  z.object({
    ...base, event: z.literal("pull_request"), repositoryId: z.number().int(), repository: z.string(), number: z.number().int(),
    action: z.enum(["opened", "reopened", "synchronize", "closed"]),
    head: z.object({ ref: z.string(), sha: z.string(), repository: z.string().nullable(), fork: z.boolean() }),
  }),
  z.object({ ...base, event: z.literal("installation"), action: z.enum(["created", "deleted"]), account: z.string().nullable(), accountType: z.string().nullable(), repositorySelection: z.enum(["all", "selected"]) }),
]);
type Payload = z.output<typeof webhookJobPayloadSchema>;
type PullRequestPayload = Extract<Payload, { event: "pull_request" }>;

export default function registerWebhookJob(deps: Deps): void {
  registerHandler(WEBHOOK_JOB_TYPE, (job) => runWebhook(deps, job));
}

/** The branch name a pull request's preview goes by: a fork's gets its owner in front (a branch name cannot hold `:`, so it never meets a real branch). */
export const previewBranchOf = (pr: Pick<PullRequestPayload, "head">): string =>
  pr.head.fork ? `${pr.head.repository?.split("/")[0] ?? "unknown"}:${pr.head.ref}` : pr.head.ref;

/** GitHub could not be reached, or answered 429 or 5xx: worth another try, where a refusal (a branch that is gone, access lost) is not. */
const worthAnotherTry = (e: unknown): boolean => e instanceof GithubError && (e.githubStatus === 0 || e.githubStatus === 429 || e.githubStatus >= 500);

/**
 * A delivery that cannot be acted on is logged, and GitHub has long since been answered. It throws only when GitHub itself failed for a moment, so the job is tried again
 * (webhooks.ts gives it three attempts): GitHub's own "Redeliver" is answered `duplicate`, so nothing else would bring the push back. A second try is safe: `alreadyOnItsWay`.
 */
export async function runWebhook(deps: Deps, job: Pick<JobInfo, "payload">): Promise<void> {
  const parsed = webhookJobPayloadSchema.safeParse(job.payload);
  if (!parsed.success) return void deps.log?.warn({ problem: "payload" }, "A queued webhook delivery was not understood and is dropped");
  const p = parsed.data;
  try {
    const [owner] = await deps.db.select({ id: user.id }).from(user).where(and(eq(user.organisationId, p.organisationId), eq(user.isOwner, true))).limit(1);
    if (!owner) return;
    const by = serverOrigin(p.organisationId, owner.id);
    if (p.event === "installation") await onInstallation(deps, by, p);
    else if (p.event === "push") await onPush(deps, by, p);
    else if (p.action === "closed") await onClosed(deps, by, p);
    else await onOpenedOrUpdated(deps, by, p);
  } catch (e) {
    if (worthAnotherTry(e)) throw e;
    deps.log?.warn({ delivery: p.delivery, event: p.event, reason: reasonOf(e) }, "A GitHub webhook delivery could not be acted on");
  }
}

async function onInstallation(deps: Deps, by: ServerOrigin, p: Extract<Payload, { event: "installation" }>): Promise<void> {
  const { db } = deps;
  if (p.action === "deleted") {
    const rows = await db.update(gitInstallation).set({ removedAt: deps.clock() })
      .where(and(eq(gitInstallation.organisationId, by.organisationId), eq(gitInstallation.installationId, p.installationId), isNull(gitInstallation.removedAt))).returning();
    for (const row of rows) {
      await recordAudit(db, { by, action: "github.uninstall", target: { type: "git_installation", id: row.id }, organisationId: row.organisationId, detail: { installationId: p.installationId, account: row.accountLogin, sender: p.sender } });
    }
    return;
  }
  // `created` never records an installation: the app is public, so anyone on GitHub can install it, and only an install an owner or admin finishes
  // through the setup page (connect.ts, recordInstallation) counts. It only refreshes a row already recorded (the account's name and selection).
  if (!p.account) return;
  await db.update(gitInstallation).set({ accountLogin: p.account, accountType: p.accountType ?? "User", repositorySelection: p.repositorySelection })
    .where(and(eq(gitInstallation.organisationId, by.organisationId), eq(gitInstallation.installationId, p.installationId), isNull(gitInstallation.removedAt)));
}

/** The apps of this organisation that deploy this repository (GitHub's id: it survives a rename). */
const appsOf = (deps: Deps, organisationId: string, repositoryId: number) =>
  deps.db.select().from(app).where(and(eq(app.organisationId, organisationId), sql`${app.source}->>'type' = 'github'`, sql`(${app.source}->>'repositoryId')::bigint = ${repositoryId}`));

const projectOf = async (deps: Deps, row: AppRow) => (await deps.db.select({ id: project.id, slug: project.slug }).from(project).where(eq(project.id, row.projectId)))[0]!;

/** Is this commit already live in the environment, or on its way (queued, building, starting)? Then another deployment of it is not wanted. */
async function alreadyOnItsWay(deps: Deps, environmentId: string, sha: string): Promise<boolean> {
  const rows = await deps.db.select({ id: deployment.id }).from(deployment)
    .where(and(eq(deployment.environmentId, environmentId), eq(deployment.commitSha, sha), inArray(deployment.status, [...IN_PROGRESS, "live"]))).limit(1);
  return rows.length > 0;
}

async function onPush(deps: Deps, by: ServerOrigin, p: Extract<Payload, { event: "push" }>): Promise<void> {
  if (!p.ref.startsWith("refs/heads/")) return;
  const branch = p.ref.slice("refs/heads/".length);
  for (const row of await appsOf(deps, by.organisationId, p.repositoryId)) {
    if (row.source.type !== "github" || (p.deleted && row.source.branch === branch)) continue; // a push never removes production
    if (p.deleted) await removePreview(deps, row, branch, { by, projectId: row.projectId, detail: { trigger: "push", deleted: true, sender: p.sender } });
    else if (row.source.branch === branch) { if (row.deployOnPush) await pushToProduction(deps, by, p, row); }
    else if (previewBranchAllowed(row.previewBranches, branch) || await hasBranchDomain(deps, row.id, branch)) await pushToPreview(deps, by, p, row, branch);
  }
}

/** Does the app serve this branch on a domain of its own (`domain.branch`, phase 11)? */
async function hasBranchDomain(deps: Deps, appId: string, branch: string): Promise<boolean> {
  const rows = await deps.db.select({ id: domain.id }).from(domain).where(and(eq(domain.appId, appId), eq(domain.branch, branch))).limit(1);
  return rows.length > 0;
}

async function pushToProduction(deps: Deps, by: ServerOrigin, p: Extract<Payload, { event: "push" }>, row: AppRow): Promise<void> {
  const [env] = await deps.db.select().from(environment).where(and(eq(environment.appId, row.id), eq(environment.kind, "production")));
  if (!env || await alreadyOnItsWay(deps, env.id, p.after)) return;
  try {
    await deployFromGit(deps, { app: row, project: await projectOf(deps, row), environment: env, ref: p.after, by, unlessLive: true, auditDetail: { trigger: "push", sender: p.sender } });
  } catch (e) {
    if (!(e instanceof ApiException) || worthAnotherTry(e)) throw e;
    deps.log?.warn({ delivery: p.delivery, app: row.slug, code: e.error.code, reason: e.error.detail?.reason }, "A push to the production branch was not deployed");
  }
}

/** The branch's preview (made if it is not there; refused past the cap, and logged), at the commit pushed. A pull request's own event for the same commit finds it queued and does nothing, or the other way round. */
async function pushToPreview(deps: Deps, by: ServerOrigin, p: Extract<Payload, { event: "push" }>, row: AppRow, branch: string): Promise<void> {
  try {
    const env = await ensurePreviewEnvironment(deps, row, branch);
    if (await alreadyOnItsWay(deps, env.id, p.after)) return;
    await deployFromGit(deps, {
      app: row, project: await projectOf(deps, row), environment: { id: env.id, kind: env.kind, branch: env.branch }, ref: p.after, by, unlessLive: true,
      auditDetail: { trigger: "push", sender: p.sender },
    });
  } catch (e) {
    if (!(e instanceof ApiException) || worthAnotherTry(e)) throw e;
    deps.log?.warn({ delivery: p.delivery, app: row.slug, branch, code: e.error.code, reason: e.error.detail?.reason }, "A push to a branch was not deployed to a preview");
  }
}

async function onOpenedOrUpdated(deps: Deps, by: ServerOrigin, p: PullRequestPayload): Promise<void> {
  for (const row of await appsOf(deps, by.organisationId, p.repositoryId)) {
    if (row.source.type !== "github") continue;
    if (p.head.fork && !row.previewsFromForks) {
      deps.log?.warn({ delivery: p.delivery, app: row.slug, pullRequest: p.number }, "A pull request from a fork gets no preview: this app does not allow them");
      continue;
    }
    if (!previewBranchAllowed(row.previewBranches, p.head.ref) && !(await hasBranchDomain(deps, row.id, previewBranchOf(p)))) {
      await say(deps, row, p, ["**Status:** No preview", row.previewBranches.enabled ? "The preview branches of this app leave this branch out." : "Previews of branches are off for this app."]);
      continue;
    }
    try {
      const env = await ensurePreviewEnvironment(deps, row, previewBranchOf(p));
      if (env.pullRequestNumber !== p.number) await deps.db.update(environment).set({ pullRequestNumber: p.number }).where(eq(environment.id, env.id));
      if (await alreadyOnItsWay(deps, env.id, p.head.sha)) continue;
      await deployFromGit(deps, {
        app: row, project: await projectOf(deps, row), environment: { id: env.id, kind: env.kind, branch: env.branch }, ref: p.head.sha, by, unlessLive: true,
        auditDetail: { trigger: "pull_request", pullRequest: p.number, sender: p.sender },
      });
    } catch (e) {
      if (!(e instanceof ApiException) || worthAnotherTry(e)) throw e;
      if (e.error.code === "conflict" && e.error.detail?.reason === "already_live") continue;
      // Said where the people who asked for the preview will look.
      deps.log?.warn({ delivery: p.delivery, app: row.slug, code: e.error.code, reason: e.error.detail?.reason }, "A pull request's preview was not deployed");
      await say(deps, row, p, ["**Status:** Not deployed", e.error.message, ...(e.error.hint ? [e.error.hint] : [])]);
    }
  }
}

async function onClosed(deps: Deps, by: ServerOrigin, p: PullRequestPayload): Promise<void> {
  for (const row of await appsOf(deps, by.organisationId, p.repositoryId)) {
    const removed = await removePreview(deps, row, previewBranchOf(p), {
      by, projectId: row.projectId, detail: { trigger: "pull_request", pullRequest: p.number, sender: p.sender },
    });
    if (removed.removed) await say(deps, row, p, ["**Status:** Removed", "The pull request is closed, so its preview is gone."]);
  }
}

/** Writes in the app's comment on the pull request (made if it is not there). Never throws. */
async function say(deps: Deps, row: AppRow, p: PullRequestPayload, lines: string[]): Promise<void> {
  const source = row.source;
  if (source.type !== "github") return;
  const body = [markerOf(row.id), `### ${brand.productName} preview`, "", ...lines.map((l) => l.replace(/\s+/g, " ").trim())].join("\n");
  try {
    const gh = await githubClient(deps, row.organisationId);
    await tryTwice(deps, "comment", p.delivery, () => upsertPullRequestComment(gh, source.installationId, p.repository, p.number, markerOf(row.id), body));
  } catch (e) {
    deps.log?.warn({ delivery: p.delivery, reason: reasonOf(e) }, "GitHub could not be told about a pull request's preview");
  }
}
