import { Readable } from "node:stream";
import { and, eq, sql } from "drizzle-orm";
import { deploymentStepNames, type StoredStep } from "@onenomad/schema/entities/deployment";
import { ApiException } from "@onenomad/schema/errors";
import { enqueueBuild } from "../build/build.job.ts";
import { deleteUpload, storeGitArchive } from "../build/upload.ts";
import { app, deployment } from "../db/schema.ts";
import { diagnose, type DiagnoseFacts } from "../deploy/diagnose.ts";
import { loadBaseFacts } from "../deploy/facts.ts";
import type { Deps } from "../http/deps.ts";
import { registerHandler, type JobInfo } from "../jobs/queue.ts";
import { appendLog, closeLog, type LogTarget } from "../logs/store.ts";
import { brand } from "@onenomad/schema/brand";
import { GithubError, forgetInstallationTokens, githubClient } from "./client.ts";
import { FETCH_JOB_TYPE, githubSourceOf, repoPath } from "./source.ts";
import { tryReport } from "./report.ts";
import { tryRecordDeployFailed } from "../notify/events.ts";

// Step two of a deployment from git (the first is source.ts): downloads the commit's archive with the installation's token, stores it as an
// upload (build/upload.ts: the same checks and size limit as an uploaded folder), points the deployment at it and queues the build. The build job then
// runs as it does for an upload. A failure ends the deployment as failed, with a diagnosis, instead of leaving it queued.

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;

export default function registerFetchJob(deps: Deps): void {
  registerHandler(FETCH_JOB_TYPE, (job, signal) => runFetch(deps, job, signal));
}

type Problem = NonNullable<DiagnoseFacts["source"]>["problem"];
class SourceProblem extends Error {
  readonly problem: Problem;
  constructor(problem: Problem, detail: string) {
    super(detail);
    this.problem = problem;
  }
}

/** The archive of a commit as a stream. One retry after a 401 or 403 with a fresh token; the redirect to GitHub's download host gets no credentials. */
async function download(deps: Deps, organisationId: string, source: { repo: string; installationId: number }, sha: string, signal: AbortSignal): Promise<Readable> {
  const gh = await githubClient(deps, organisationId);
  const first = new URL(`${repoPath(source.repo)}/tarball/${sha}`, `${gh.apiUrl}/`);
  for (let attempt = 1; ; attempt++) {
    let token: string;
    try {
      token = (await gh.installationToken(source.installationId)).token;
    } catch (e) {
      // The installation is gone (404) or the app was suspended (401, 403): access, not an outage.
      const status = e instanceof GithubError ? e.githubStatus : 0;
      throw new SourceProblem([401, 403, 404].includes(status) ? "access" : "unavailable", e instanceof GithubError ? e.error.message : "GitHub could not be reached.");
    }
    let res: Response;
    try {
      res = await get(first, { authorization: `Bearer ${token}` }, signal);
    } catch (e) {
      if (e instanceof SourceProblem || signal.aborted) throw e;
      throw new SourceProblem("unavailable", "GitHub could not be reached.");
    }
    if (res.ok && res.body) return Readable.fromWeb(res.body as never);
    await res.body?.cancel().catch(() => undefined);
    if ((res.status === 401 || res.status === 403) && attempt === 1) {
      forgetInstallationTokens(deps, gh.connectionId); // the token may have been revoked early: a fresh one, once
      continue;
    }
    if (res.status === 404) throw new SourceProblem("gone", "GitHub answered 404");
    if (res.status === 401 || res.status === 403) throw new SourceProblem("access", `GitHub answered ${res.status}`);
    throw new SourceProblem("unavailable", `GitHub answered ${res.status}`);
  }
}

/** One GET that follows redirects by hand: the credentials go to the first address only, as on GitHub (the archive's host is another origin). */
async function get(url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  let current = url;
  for (let hops = 0; ; hops++) {
    const res = await fetch(current, {
      redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
      headers: { "user-agent": brand.productName.replaceAll(" ", "-"), ...(hops === 0 ? headers : {}) },
    });
    const next = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!next) return res;
    if (hops >= MAX_REDIRECTS) throw new SourceProblem("unavailable", "GitHub redirected too many times");
    current = new URL(next, current);
    if (current.protocol !== "https:" && current.protocol !== "http:") throw new SourceProblem("unavailable", "GitHub redirected to an address that is not http(s)");
  }
}

export async function runFetch(deps: Deps, job: Pick<JobInfo, "payload">, signal: AbortSignal): Promise<void> {
  const { db, config } = deps;
  const deploymentId = job.payload.deploymentId;
  if (typeof deploymentId !== "string") throw new Error("The fetch job has no deploymentId in its payload.");
  const [dep] = await db.select().from(deployment).where(eq(deployment.id, deploymentId));
  if (!dep || dep.status !== "queued" || dep.sourceUploadId) return; // gone, cancelled or already fetched
  const [theApp] = await db.select().from(app).where(eq(app.id, dep.appId));
  const source = theApp && githubSourceOf(theApp);
  if (!theApp || !source || !dep.commitSha) return;

  const target: LogTarget = { dataDir: config.dataDir, deploymentId };
  const note = (text: string) => appendLog(target, { stream: "system", step: "build", text }).catch(() => undefined);
  await note(`Fetching ${source.repo} at ${dep.commitSha.slice(0, 7)} from GitHub.`);
  let uploadId: string | null = null;
  try {
    const body = await download(deps, theApp.organisationId, source, dep.commitSha, signal);
    const stored = await storeGitArchive(db, {
      dataDir: config.dataDir, organisationId: theApp.organisationId, appId: theApp.id,
      by: { userId: dep.actorUserId, tokenId: dep.actorTokenId }, stream: body, maxBytes: config.maxUploadBytes,
    });
    uploadId = stored.id;
    await note(`Fetched ${stored.fileCount} files (${stored.sizeBytes} bytes).`);
    // The source and the build job go in together; a cancel that landed meanwhile wins and the archive is dropped.
    const queued = await db.transaction(async (tx) => {
      const moved = await tx.update(deployment).set({ sourceUploadId: stored.id })
        .where(and(eq(deployment.id, deploymentId), eq(deployment.status, "queued"))).returning({ id: deployment.id });
      if (moved.length) await enqueueBuild(tx, { id: deploymentId, organisationId: dep.organisationId });
      return moved.length > 0;
    });
    if (!queued) await deleteUpload(db, config.dataDir, stored.id);
  } catch (err) {
    if (uploadId) await deleteUpload(db, config.dataDir, uploadId).catch(() => undefined);
    if (signal.aborted) return; // a cancel stops the job; the cancel route records it
    const problem = problemOf(err);
    const failure = diagnose({
      ...(await loadBaseFacts(db, dep, theApp)), step: "build", lastLines: [], source: { repository: source.repo, ...problem },
    });
    await note(failure.reason);
    const at = new Date().toISOString();
    const failedNow = await db.update(deployment).set({
      status: "failed", failure, finishedAt: sql`now()`,
      steps: deploymentStepNames.map((name): StoredStep => ({ name, status: name === "build" ? "failed" : "skipped", startedAt: null, finishedAt: name === "build" ? at : null })),
    }).where(and(eq(deployment.id, deploymentId), eq(deployment.status, "queued"))).returning({ id: deployment.id });
    if (failedNow.length > 0) await tryRecordDeployFailed(db, dep, failure);
    await tryReport(db, dep);
    await closeLog(target).catch(() => undefined);
    deps.log?.warn({ deploymentId, problem: problem.problem }, "Fetching the source from GitHub failed");
  }
}

function problemOf(err: unknown): { problem: Problem; detail?: string } {
  if (err instanceof SourceProblem) return { problem: err.problem, detail: err.message };
  if (err instanceof GithubError) {
    const s = err.githubStatus;
    return { problem: s === 404 ? "gone" : s === 401 || s === 403 ? "access" : "unavailable", detail: err.error.message };
  }
  if (err instanceof ApiException) {
    if (err.error.code === "upload_too_large") return { problem: "too_large" };
    if (err.error.code === "upload_unsafe") return { problem: "unsafe", detail: [err.error.detail?.reason, err.error.detail?.path].filter(Boolean).join(": ") };
    if (err.error.code === "not_found") return { problem: "gone" };
  }
  return { problem: "unavailable", detail: "an unexpected error on this server; see its log" };
}
