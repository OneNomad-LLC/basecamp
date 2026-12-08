import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { deploymentStepNames, type StoredStep } from "@onenomad/schema/entities/deployment";
import type { AppSource } from "@onenomad/schema/entities/app";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { GithubRepository } from "@onenomad/schema/entities/git-connection";
import { recordAudit, type ServerOrigin } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import { enqueue } from "../jobs/queue.ts";
import type { DbOrTx } from "../db/client.ts";
import { deployment, gitInstallation } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import type { AppRow } from "../projects/lookup.ts";
import { GithubError, githubClient } from "./client.ts";
import { listRepositories } from "./connect.ts";
import { reportDeployment } from "./report.ts";

// Deploying from a GitHub repository (task 2.8). The one place that knows how a git deployment is made, for the routes that start one
// (import, sync) and for the ones to come (a push webhook, a preview):
//
//   const { deployment, commit } = await deployFromGit(deps, { app, project, environment, by, ip });   // the environment's branch, or `ref`: a branch or a sha
//
// What it does: asks GitHub which commit the ref is, writes a queued deployment that names the commit, and queues a `fetch_source` job (fetch.job.ts),
// which downloads the commit's archive into the upload pipeline and then queues the build as an upload deployment's. Asking GitHub is the only thing
// that happens in the request: a bad ref, a repository that is gone or lost access is an error answered at once; the download's own failures end
// the deployment as `failed` with a diagnosis.

export const FETCH_JOB_TYPE = "fetch_source";

export type GithubSource = Extract<AppSource, { type: "github" }>;
export const githubSourceOf = (row: Pick<AppRow, "source">): GithubSource | null => (row.source.type === "github" ? row.source : null);

export interface GitCommit {
  sha: string;
  /** The first line of the message, at most 200 characters. */
  message: string;
  /** The GitHub login of the author, else the name on the commit. */
  author: string | null;
}

const MESSAGE_LIMIT = 200;
const commitOf = z.object({
  sha: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/), // SHA-1, or SHA-256 for a repository made with that object format
  commit: z.object({ message: z.string().default(""), author: z.object({ name: z.string().nullish() }).nullish() }),
  author: z.object({ login: z.string() }).nullish(),
});

/** `a/b` to its two names, each safe in a path. A name GitHub would never accept is refused before it is put in an address. */
export function repoPath(repo: string): string {
  const [owner, name, ...more] = repo.split("/");
  if (!owner || !name || more.length || !/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name) || [owner, name].some((x) => x === "." || x === "..")) throw new Error(`Not a repository name: ${repo}`);
  return `/repos/${owner}/${name}`;
}

const gone = (repo: string) => new ApiException(apiError("not_found", { reason: "repository_gone" }, {
  message: `GitHub has no repository ${repo} that this server's GitHub App can see.`,
  hint: "It was deleted, renamed or moved, or the app lost access to it. Check it on GitHub, and import it again under its new name if it moved.",
}));
const lostAccess = (repo: string) => new ApiException(apiError("conflict", { reason: "github_access_lost" }, {
  message: `GitHub no longer lets this server read ${repo}.`,
  hint: `Give the GitHub App access to the repository again (\`${brand.cliCommand} github status\` shows where it is installed), then try again.`,
}));
const noBranch = (repo: string, ref: string) => new ApiException(apiError("not_found", { reason: "branch_not_found" }, {
  message: `${repo} has no branch or commit "${ref}".`,
  hint: "Check the branch name on GitHub, or leave it out to use the repository's default branch.",
}));

/** The commit a branch (or a sha) is, now. GitHub's refusals become the API's own errors; anything else (GitHub down) stays `github_error`. */
export async function resolveCommit(deps: Deps, organisationId: string, source: Pick<GithubSource, "repo" | "installationId">, ref: string): Promise<GitCommit> {
  const gh = await githubClient(deps, organisationId);
  try {
    const found = commitOf.safeParse(await gh.installation(source.installationId, "GET", `${repoPath(source.repo)}/commits/${encodeURIComponent(ref)}`));
    if (!found.success) throw new GithubError(0, "GitHub's answer for the commit was not what was expected.");
    const c = found.data;
    return {
      sha: c.sha,
      message: (c.commit.message.split("\n")[0] ?? "").trim().slice(0, MESSAGE_LIMIT),
      author: c.author?.login ?? c.commit.author?.name ?? null,
    };
  } catch (e) {
    if (e instanceof GithubError) {
      if (e.githubStatus === 404) throw gone(source.repo);
      if (e.githubStatus === 409 || e.githubStatus === 422) throw noBranch(source.repo, ref); // an empty repository is 409; an unknown ref is 422
      if (e.githubStatus === 401 || e.githubStatus === 403) throw lostAccess(source.repo);
    }
    throw e;
  }
}

/** Whether the repository has a branch of that name: null when that cannot be told (GitHub is not connected, not reachable, or refused the call). Never throws. */
export async function hasBranch(deps: Deps, organisationId: string, source: Pick<GithubSource, "repo" | "installationId">, branch: string): Promise<boolean | null> {
  try {
    const gh = await githubClient(deps, organisationId);
    await gh.installation(source.installationId, "GET", `${repoPath(source.repo)}/branches/${branch.split("/").map(encodeURIComponent).join("/")}`);
    return true;
  } catch (e) {
    return e instanceof GithubError && e.githubStatus === 404 ? false : null;
  }
}

/** The repository the connection sees that the user means: `owner/name` (any case) or GitHub's numeric id. Not seeing it is `not_found`. */
export async function findRepository(deps: Deps, organisationId: string, wanted: string): Promise<GithubRepository> {
  const all = await listRepositories(deps, organisationId);
  const lower = wanted.toLowerCase();
  const found = all.find((r) => (/^\d+$/.test(wanted) ? r.id === Number(wanted) : r.fullName.toLowerCase() === lower));
  if (found) return found;
  throw new ApiException(apiError("not_found", { reason: "repository_not_visible" }, {
    message: `This server's GitHub App cannot see a repository "${wanted}".`,
    hint: `Check the name, and that the app is installed on the account or organisation that owns it with access to this repository (\`${brand.cliCommand} github repos\` lists what it sees).`,
  }));
}

export type GitActor = Principal | ServerOrigin;

export interface QueueGitDeployment {
  app: Pick<AppRow, "id" | "organisationId" | "slug">;
  project: { id: string; slug: string };
  environment: { id: string; kind: string };
  source: Pick<GithubSource, "repo">;
  commit: GitCommit;
  by: GitActor;
  ip?: string | null;
  now: Date;
  /** More for the audit event's detail (a webhook adds who pushed). */
  auditDetail?: Record<string, unknown>;
}

/** Writes the queued deployment, its audit event and the fetch job. Call inside the transaction that also holds whatever else must exist with it (an import's app). */
export async function queueGitDeployment(tx: DbOrTx, q: QueueGitDeployment) {
  const id = newId(idPrefixes.deployment);
  const [row] = await tx.insert(deployment).values({
    id, organisationId: q.app.organisationId, appId: q.app.id, environmentId: q.environment.id, ref: q.commit.sha,
    commitSha: q.commit.sha, commitMessage: q.commit.message, commitAuthor: q.commit.author, repository: q.source.repo,
    status: "queued",
    steps: deploymentStepNames.map((name): StoredStep => ({ name, status: "pending", startedAt: null, finishedAt: null })),
    actorType: q.by.kind === "token" ? "token" : "user", actorUserId: q.by.userId,
    actorTokenId: q.by.kind === "token" ? q.by.tokenId : null, createdAt: q.now,
  }).returning();
  await recordAudit(tx, {
    by: q.by, action: "deployment.create", target: { type: "deployment", id }, organisationId: q.app.organisationId, projectId: q.project.id,
    detail: { app: q.app.slug, project: q.project.slug, source: "github", repository: q.source.repo, sha: q.commit.sha, environment: q.environment.kind, ...q.auditDetail }, ip: q.ip,
  });
  await enqueue(tx, { organisationId: q.app.organisationId, type: FETCH_JOB_TYPE, payload: { deploymentId: id } });
  await reportDeployment(tx, row!); // "pending" on GitHub
  return row!;
}

export interface DeployFromGitInput {
  app: AppRow;
  project: { id: string; slug: string };
  /** The environment to deploy to: production, or (task 2.9) a preview. */
  environment: { id: string; kind: string; branch: string | null };
  /** A branch name or a commit sha. Default: the environment's branch, else the app's production branch. */
  ref?: string;
  /** Who started it. A webhook passes `serverOrigin(...)`. */
  by: GitActor;
  ip?: string | null;
  /** Refuse (409 `already_live`) when the environment is already serving this commit. */
  unlessLive?: boolean;
  /** More for the audit event's detail. */
  auditDetail?: Record<string, unknown>;
}

export interface GitDeployPlan {
  source: GithubSource;
  ref: string;
  commit: GitCommit;
  /** The deployment serving this environment now, and whether it is this very commit. */
  live: { id: string; sha: string | null } | null;
  alreadyLive: boolean;
}

/** What a deploy would do, without doing it: asks GitHub for the commit and looks at what is live. Also the dry run's answer. */
export async function planGitDeploy(deps: Deps, input: Pick<DeployFromGitInput, "app" | "environment" | "ref">): Promise<GitDeployPlan> {
  const source = githubSourceOf(input.app);
  if (!source) {
    throw new ApiException(apiError("conflict", { reason: "not_github_source" }, {
      message: `${input.app.name} is deployed from uploaded folders, not from a GitHub repository.`,
      hint: `Deploy a folder with \`${brand.cliCommand} deploy\`, or import the repository as a new app with \`${brand.cliCommand} apps import <owner/name>\`.`,
    }));
  }
  const [removed] = await deps.db.select({ id: gitInstallation.id }).from(gitInstallation)
    .where(and(eq(gitInstallation.installationId, source.installationId), isNotNull(gitInstallation.removedAt))).limit(1);
  if (removed) {
    throw new ApiException(apiError("conflict", { reason: "github_access_removed" }, {
      message: `GitHub access was removed: this server's GitHub App was uninstalled from the account that owns ${source.repo}.`,
      hint: `Install the app again (\`${brand.cliCommand} github status\` shows where), then import ${source.repo} again as a new app.`,
    }));
  }
  const ref = input.ref ?? input.environment.branch ?? source.branch;
  const commit = await resolveCommit(deps, input.app.organisationId, source, ref);
  const [live] = await deps.db.select({ id: deployment.id, sha: deployment.commitSha }).from(deployment)
    .where(and(eq(deployment.environmentId, input.environment.id), eq(deployment.status, "live")));
  return { source, ref, commit, live: live ?? null, alreadyLive: live?.sha === commit.sha };
}

export const alreadyLive = (plan: GitDeployPlan, appSlug: string) => new ApiException(apiError("conflict", { reason: "already_live", liveDeploymentId: plan.live?.id ?? null }, {
  message: `Commit ${plan.commit.sha.slice(0, 7)} of ${plan.source.repo} (${plan.ref}) is already live.`,
  hint: `Push a new commit, or deploy it again anyway with \`${brand.cliCommand} apps sync --app ${appSlug} --force\`.`,
}));

/** Deploys a commit of the app's repository to an environment. Returns the queued deployment: follow it like any other. */
export async function deployFromGit(deps: Deps, input: DeployFromGitInput) {
  const plan = await planGitDeploy(deps, input);
  if (input.unlessLive && plan.alreadyLive) throw alreadyLive(plan, input.app.slug);
  const deploymentRow = await deps.db.transaction((tx) => queueGitDeployment(tx, {
    app: input.app, project: input.project, environment: input.environment, source: plan.source, commit: plan.commit, by: input.by, ip: input.ip, now: deps.clock(), auditDetail: input.auditDetail,
  }));
  return { deployment: deploymentRow, commit: plan.commit };
}
