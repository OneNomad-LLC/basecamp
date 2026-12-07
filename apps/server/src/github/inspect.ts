import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { rootDirectoryProblem } from "@onenomad/schema/entities/app";
import type { GithubInspection } from "@onenomad/schema/entities/git-connection";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { gitInstallation } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { validationFailed } from "../http/errors.ts";
import { GithubError, githubClient } from "./client.ts";
import { detect, candidateDirectories, filesToRead, MAX_FILE_BYTES, type RepoFiles } from "./detect.ts";
import { detectSetup, setupFilesToRead } from "./setup.ts";
import { findRepository, repoPath, resolveCommit } from "./source.ts";

// Looking into a repository without cloning it (for the import screen): its branches and what it is. Reads go through the GitHub App's installation
// token, so only what the app can see is answered. A repository that is gone, or that the app lost, is the same `not_found` the import gives.

export interface RepositoryRef {
  fullName: string;
  defaultBranch: string;
  installationId: number;
}

const notVisible = (repo: string) => new ApiException(apiError("not_found", { reason: "repository_not_visible" }, {
  message: `This server's GitHub App cannot see a repository "${repo}".`,
  hint: "Check the name, and that the app is installed on the account that owns it with access to this repository.",
}));

const repositoryJson = z.object({ full_name: z.string(), default_branch: z.string() });

/** The repository the caller means, with the installation that reaches it. With `installation` one call to GitHub; without, the connection's list is searched. */
export async function resolveRepository(deps: Deps, organisationId: string, repository: string, installation?: number): Promise<RepositoryRef> {
  if (installation === undefined) {
    const r = await findRepository(deps, organisationId, repository);
    return { fullName: r.fullName, defaultBranch: r.defaultBranch, installationId: r.installationId };
  }
  const gh = await githubClient(deps, organisationId);
  // The installation must be one of this connection's: its token is asked of GitHub only then.
  const [mine] = await deps.db.select({ id: gitInstallation.id }).from(gitInstallation)
    .where(and(eq(gitInstallation.connectionId, gh.connectionId), eq(gitInstallation.installationId, installation), isNull(gitInstallation.removedAt)));
  if (!mine) throw notVisible(repository);
  try {
    const parsed = repositoryJson.safeParse(await gh.installation(installation, "GET", repoPath(repository)));
    if (!parsed.success) throw new GithubError(0, "GitHub's answer for the repository was not what was expected.");
    return { fullName: parsed.data.full_name, defaultBranch: parsed.data.default_branch, installationId: installation };
  } catch (e) {
    if (e instanceof GithubError && (e.githubStatus === 404 || e.githubStatus === 403)) throw notVisible(repository);
    throw e;
  }
}

const branchPage = z.array(z.object({ name: z.string() }));

/** One page of branches, the default first (on the first page; later pages leave it out). `cursor` is GitHub's page number. */
export async function listBranches(deps: Deps, organisationId: string, repo: RepositoryRef, page: { limit: number; cursor?: string }) {
  const number = page.cursor === undefined ? 1 : Number(page.cursor);
  if (!Number.isInteger(number) || number < 1) throw new ApiException(apiError("validation_failed", { reason: "bad_cursor" }, { message: "That cursor is not one this route gave.", hint: "Leave the cursor out to start from the first page." }));
  const gh = await githubClient(deps, organisationId);
  // https://docs.github.com/en/rest/branches/branches#list-branches
  const parsed = branchPage.safeParse(await gh.installation(repo.installationId, "GET", `${repoPath(repo.fullName)}/branches`, { query: { per_page: page.limit, page: number } }));
  if (!parsed.success) throw new GithubError(0, "GitHub's list of branches was not what was expected.");
  const names = parsed.data.map((b) => b.name).filter((n) => n !== repo.defaultBranch);
  return {
    items: [...(number === 1 ? [{ name: repo.defaultBranch, default: true }] : []), ...names.map((name) => ({ name, default: false }))],
    // A full page may be the last one: the next call then answers an empty page, which is harmless.
    nextCursor: parsed.data.length === page.limit ? String(number + 1) : null,
  };
}

const treeJson = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string(), type: z.string(), size: z.number().optional() })),
});
const contentJson = z.object({ type: z.literal("file"), encoding: z.literal("base64"), content: z.string() });

const MAX_READS = 24;
const READ_AT_ONCE = 6;

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** What a repository (at `ref`, default branch when omitted) holds at `rootDirectory`, and which folders look like apps. */
export async function inspectRepository(deps: Deps, organisationId: string, repo: RepositoryRef, opts: { ref?: string; rootDirectory?: string }): Promise<GithubInspection> {
  const rootDirectory = (opts.rootDirectory ?? ".").replace(/\/+$/, "") || ".";
  const problem = rootDirectory === "." ? null : rootDirectoryProblem(rootDirectory);
  if (problem) throw validationFailed([{ in: "query", path: "rootDirectory", message: problem }]);

  const ref = opts.ref ?? repo.defaultBranch;
  // The commit first: it answers a bad branch or a repository that is gone in the import's own words, and the tree and files are read at that very commit.
  const commit = await resolveCommit(deps, organisationId, { repo: repo.fullName, installationId: repo.installationId }, ref);
  const gh = await githubClient(deps, organisationId);
  const base = repoPath(repo.fullName);
  const notes: string[] = [];

  // https://docs.github.com/en/rest/git/trees#get-a-tree : one call; `truncated` means the list was cut at GitHub's limit.
  let tree: z.infer<typeof treeJson>;
  try {
    const parsed = treeJson.safeParse(await gh.installation(repo.installationId, "GET", `${base}/git/trees/${commit.sha}`, { query: { recursive: 1 } }));
    if (!parsed.success) throw new GithubError(0, "GitHub's list of files was not what was expected.");
    tree = parsed.data;
  } catch (e) {
    // An empty repository has no tree.
    if (!(e instanceof GithubError && e.githubStatus === 409)) throw e;
    tree = { tree: [], truncated: false };
  }
  const blobs = tree.tree.filter((e) => e.type === "blob");
  const paths = blobs.map((e) => e.path);
  const truncated = tree.truncated === true;
  if (truncated) notes.push("The repository is very large, so GitHub listed only part of its files: folders may be missing from the list of root directories.");
  if (!blobs.length && !truncated) notes.push("The repository has no files at this commit.");
  if (rootDirectory !== "." && !truncated && !paths.some((p) => p.startsWith(`${rootDirectory}/`))) {
    throw new ApiException(apiError("not_found", { reason: "root_directory_not_found" }, {
      message: `${repo.fullName} has no folder "${rootDirectory}" at ${ref}.`,
      hint: "Pick one of the root directories the inspection lists, or leave it out for the top of the repository.",
    }));
  }

  const candidates = candidateDirectories(paths);
  const sizes = new Map(blobs.map((e) => [e.path, e.size ?? 0]));
  const setupFiles = setupFilesToRead(paths, rootDirectory);
  const wanted = [...new Set([...setupFiles, ...[rootDirectory, ...candidates].flatMap((d) => filesToRead(paths, d))])]
    .filter((p) => (sizes.get(p) ?? 0) <= MAX_FILE_BYTES);
  // The folder asked about is read first: when there are more files than the cap, it is the candidates that are left unread.
  const forRoot = new Set([...filesToRead(paths, rootDirectory), ...setupFiles]);
  const ordered = [...wanted.filter((p) => forRoot.has(p)), ...wanted.filter((p) => !forRoot.has(p))].slice(0, MAX_READS);
  if (wanted.length > ordered.length) notes.push("Only some of the folders were read; the list of root directories may be less exact.");

  const text: Record<string, string> = {};
  let unreadable = 0;
  for (let i = 0; i < ordered.length; i += READ_AT_ONCE) {
    await Promise.all(ordered.slice(i, i + READ_AT_ONCE).map(async (path) => {
      try {
        // https://docs.github.com/en/rest/repos/contents#get-repository-content
        const parsed = contentJson.safeParse(await gh.installation(repo.installationId, "GET", `${base}/contents/${encodePath(path)}`, { query: { ref: commit.sha } }));
        if (parsed.success) text[path] = Buffer.from(parsed.data.content.replace(/\s/g, ""), "base64").toString("utf8");
        else unreadable++;
      } catch (e) {
        // One unreadable file must not fail the whole look; anything but a missing file is GitHub being unwell, which the next call would meet too.
        if (!(e instanceof GithubError) || e.githubStatus === 0 || e.githubStatus >= 500) throw e;
        unreadable++;
      }
    }));
  }
  if (unreadable) notes.push(`${unreadable} file${unreadable === 1 ? " was" : "s were"} not readable, so the detection may be less exact.`);

  const files: RepoFiles = { paths, text };
  const here = detect(files, rootDirectory);
  const rootDirectories = candidates
    .map((path) => ({ path, d: detect(files, path) }))
    .filter((c) => c.d.isApp && c.d.framework !== "other")
    .map((c) => ({ path: c.path, framework: c.d.framework, frameworkName: c.d.frameworkName }));
  if (rootDirectory === "." && here.framework === "other" && rootDirectories.length) {
    notes.push("Nothing at the top of the repository says how to build it, but these folders do: pick one as the root directory.");
  }

  const setup = detectSetup(files, rootDirectory, here.framework);

  return {
    repository: repo.fullName, ref, rootDirectory,
    framework: here.framework, frameworkName: here.frameworkName, rootDirectories,
    hasDockerfile: here.hasDockerfile, packageManager: here.packageManager,
    installCommand: here.installCommand, buildCommand: here.buildCommand, startCommand: here.startCommand, port: here.port,
    services: setup.services, variables: setup.variables,
    notes: [...here.notes, ...setup.notes, ...notes], truncated,
  };
}
