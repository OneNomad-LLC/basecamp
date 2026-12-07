/**
 * A fake GitHub for tests (task 2.6). One small `node:http` server stands in for github.com (the App manifest flow's
 * browser pages), api.github.com and codeload.github.com, all at one base URL: configure the server under test with
 * `fake.url` for all three. Nothing is global; every call to `startFakeGitHub()` is its own world on its own port.
 *
 * It follows the real APIs closely (field names as GitHub returns them, trimmed to what a deploy platform reads) so code
 * written against it works against GitHub:
 *   - Manifest flow:  https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
 *   - App auth:       https://docs.github.com/en/rest/apps/apps  (GET /app, GET /app/installations)
 *                     https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app
 *   - Repositories:   https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation
 *                     https://docs.github.com/en/rest/repos/repos#get-a-repository
 *                     https://docs.github.com/en/rest/branches/branches#get-a-branch
 *                     https://docs.github.com/en/rest/commits/commits#get-a-commit
 *                     https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar
 *   - Statuses:       https://docs.github.com/en/rest/commits/statuses#create-a-commit-status
 *   - PR comments:    https://docs.github.com/en/rest/issues/comments#create-an-issue-comment
 *                     https://docs.github.com/en/rest/issues/comments#update-an-issue-comment
 *   - Webhooks:       https://docs.github.com/en/webhooks/webhook-events-and-payloads  (push, pull_request, installation, ping)
 *                     https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
 *
 * Differences from GitHub, on purpose: no real browser session (the manifest and install pages redirect at once), the
 * tarball redirect points at this server (`/_codeload/...`) and needs no token, and webhooks are sent only when a test
 * calls `deliver`.
 */
import { createHash, createHmac, createPublicKey, createVerify, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// ---------------------------------------------------------------- public types

/** File contents by repository path. A `null` value (in a push) deletes the file. */
export type FileMap = Record<string, string | Buffer>;
export type FileChanges = Record<string, string | Buffer | null>;
export type Json = Record<string, unknown>;

export interface FakeApp {
  id: number;
  slug: string;
  name: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
  /** The RSA private key (PKCS#1 PEM) the app signs its JWTs with. */
  pem: string;
  owner: { login: string; type: "User" | "Organization" };
  /** The manifest as posted. */
  manifest: Json;
}

export interface FakeInstallation {
  id: number;
  appSlug: string;
  account: string;
  /** "all": every repository of the account, including ones added later. "selected": exactly `repositories`. */
  repositorySelection: "all" | "selected";
  repositories: string[];
  /** The account's type on GitHub. */
  accountType: "User" | "Organization";
}

export interface PullRequestInfo {
  number: number;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string; fork: boolean; owner: string; repo: string };
}

export interface RecordedStatus {
  id: number;
  sha: string;
  state: string;
  context: string;
  description: string | null;
  target_url: string | null;
}
export interface RecordedComment {
  id: number;
  issue: number;
  body: string;
  /** Every earlier body, oldest first, when the comment was edited. */
  history: string[];
}

/** One webhook delivery: the same object delivered twice has the same id (a redelivery, for dedup tests). */
export interface Delivery {
  id: string;
  event: "push" | "pull_request" | "installation" | "ping";
  payload: Json;
  appSlug: string;
}
export interface DeliverOptions {
  /** Defaults to the app's manifest `hook_attributes.url`. */
  url?: string;
  /** "valid" (default), "bad" (signed with the wrong secret), "none" (no signature header). */
  signature?: "valid" | "bad" | "none";
}
export interface DeliveryResult {
  delivery: Delivery;
  status: number;
  body: string;
}

export interface AddRepositoryOptions {
  /** "owner/name". */
  fullName: string;
  /** Either an object of files, or a folder on disk to read recursively. */
  files?: FileMap;
  dir?: string;
  defaultBranch?: string;
  private?: boolean;
  message?: string;
  /** The owner's account type (`Organization` shows in the repository list and the installation). */
  ownerType?: "User" | "Organization";
  /** The repository's last push, ISO 8601. Defaults to now; each `push` sets it to now. */
  pushedAt?: string;
  /** "sha256": commit ids are 64 characters, as in a repository made with Git's SHA-256 object format. Default "sha1". */
  objectFormat?: "sha1" | "sha256";
}
export interface PushOptions {
  files?: FileChanges;
  message?: string;
  /** Create the branch from the default branch's tip when it does not exist yet. */
  create?: boolean;
}
export interface PushResult {
  branch: string;
  sha: string;
  before: string;
}
export interface OpenPullRequestOptions {
  /** Head branch in the same repository (must exist). Ignored with `fork`. */
  branch?: string;
  base?: string;
  title?: string;
  draft?: boolean;
  /** A pull request from a fork: a head commit is created in the fork `owner/name` (name defaults to the repo's). */
  fork?: { owner: string; branch?: string; files?: FileChanges; message?: string };
}

export interface FakeGitHub {
  /** Base URL, no trailing slash. Use it for github.com, api.github.com and codeload alike. */
  url: string;
  close(): Promise<void>;

  /** The apps registered through the manifest flow (or `registerApp`). */
  app(slug: string): FakeApp;
  apps(): FakeApp[];
  installations(): FakeInstallation[];
  /** Install an app without the browser page: returns the installation. */
  install(slug: string, opts?: { account?: string; accountType?: "User" | "Organization"; repositories?: string[] }): FakeInstallation;
  /** Make the recursive tree answer cut off after this many entries with `truncated: true`, as GitHub does for a very large repository. Null: no limit. */
  limitTree(entries: number | null): void;
  /** Make every issued installation token invalid (they expire after an hour on GitHub). */
  expireInstallationTokens(): void;

  addRepository(opts: AddRepositoryOptions): { sha: string };
  /** Push a commit to a branch: new sha, `files` applied (null deletes). Pull requests from that branch move to the new head. */
  push(repo: string, branch: string, opts?: PushOptions): PushResult;
  /** Push a new commit to a fork pull request's head. */
  pushToFork(repo: string, prNumber: number, opts?: { files?: FileChanges; message?: string }): PushResult;
  openPullRequest(repo: string, opts: OpenPullRequestOptions): PullRequestInfo;
  closePullRequest(repo: string, number: number): PullRequestInfo;
  /** Merge: closes the pull request as merged and moves the base branch to a merge commit. */
  mergePullRequest(repo: string, number: number): PullRequestInfo;
  pullRequest(repo: string, number: number): PullRequestInfo;
  branchSha(repo: string, branch: string): string;

  /** Webhook builders. `app` defaults to the first app with an installation covering the repository. */
  pushEvent(repo: string, branch: string, opts?: { app?: string }): Delivery;
  pullRequestEvent(repo: string, number: number, action: "opened" | "synchronize" | "closed" | "reopened", opts?: { app?: string }): Delivery;
  installationEvent(installationId: number, action?: "created" | "deleted"): Delivery;
  pingEvent(app?: string): Delivery;
  /** Send a delivery with GitHub's headers. Calling it again with the same delivery is a redelivery (same id). */
  deliver(delivery: Delivery, opts?: DeliverOptions): Promise<DeliveryResult>;

  statuses(repo: string, sha?: string): RecordedStatus[];
  comments(repo: string, issue?: number): RecordedComment[];
}

// ---------------------------------------------------------------- internals

interface Commit {
  sha: string;
  message: string;
  parents: string[];
  files: Map<string, Buffer>;
  date: string;
}
interface PR {
  number: number;
  id: number;
  title: string;
  state: "open" | "closed";
  merged: boolean;
  draft: boolean;
  baseRef: string;
  baseSha: string;
  headRef: string;
  headSha: string;
  /** Head sha before the latest push, for `synchronize` payloads. */
  beforeSha: string;
  fork: { owner: string; repo: string; id: number } | null;
  createdAt: string;
  closedAt: string | null;
}
interface Repo {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  ownerType: "User" | "Organization";
  pushedAt: string;
  defaultBranch: string;
  objectFormat: "sha1" | "sha256";
  branches: Map<string, string>;
  commits: Map<string, Commit>;
  pushes: Map<string, { before: string; after: string; created: boolean }>;
  prs: Map<number, PR>;
  nextNumber: number;
  statuses: RecordedStatus[];
  comments: RecordedComment[];
}
type StoredApp = FakeApp & { createdAt: string };
interface Token {
  installationId: number;
  expired: boolean;
  expiresAt: number;
}

const DOCS = "https://docs.github.com/rest";
const LEVEL = { read: 1, write: 2, admin: 3 } as const;

class HttpError extends Error {
  readonly status: number;
  readonly errors?: unknown;
  constructor(status: number, message: string, errors?: unknown) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

const iso = (t = Date.now()) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
const sha1 = (s: string | Buffer) => createHash("sha1").update(s).digest("hex");
const hmac = (alg: "sha1" | "sha256", secret: string, body: string) => `${alg}=${createHmac(alg, secret).update(body).digest("hex")}`;
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "app";
const buf = (v: string | Buffer) => (typeof v === "string" ? Buffer.from(v) : v);

function readDir(dir: string, prefix = ""): FileMap {
  const out: FileMap = {};
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) Object.assign(out, readDir(full, rel));
    else out[rel] = readFileSync(full);
  }
  return out;
}

// ---- tar.gz writer (ustar, with the prefix field for longer names), like GitHub's legacy tarball

function tarHeader(name: string, size: number, type: "0" | "5", mode: number, mtime: number): Buffer {
  let prefix = "";
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut < 1 || Buffer.byteLength(name) - cut - 1 > 100) throw new Error(`fake-github: path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  const h = Buffer.alloc(512);
  const octal = (v: number, n: number, at: number) => h.write(v.toString(8).padStart(n - 1, "0"), at, "latin1");
  h.write(base, 0, "utf8");
  octal(mode, 8, 100);
  octal(0, 8, 108);
  octal(0, 8, 116);
  octal(size, 12, 124);
  octal(mtime, 12, 136);
  h.fill(" ", 148, 156);
  h.write(type, 156);
  h.write("ustar\u000000", 257, "latin1");
  h.write(prefix, 345, "utf8");
  h.write(`${[...h].reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}

function commitTarball(top: string, commit: Commit): Buffer {
  const mtime = Math.floor(Date.parse(commit.date) / 1000);
  const dirs = new Set<string>([top]);
  const paths = [...commit.files.keys()].sort();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(`${top}/${parts.slice(0, i).join("/")}`);
  }
  const blocks: Buffer[] = [];
  for (const d of [...dirs].sort()) blocks.push(tarHeader(`${d}/`, 0, "5", 0o755, mtime));
  for (const p of paths) {
    const body = commit.files.get(p)!;
    blocks.push(tarHeader(`${top}/${p}`, body.length, "0", 0o644, mtime), body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

// ---------------------------------------------------------------- the fake

export async function startFakeGitHub(): Promise<FakeGitHub> {
  let seq = 1000;
  const nextId = () => ++seq;
  const accountIds = new Map<string, number>();
  const accountId = (login: string) => {
    if (!accountIds.has(login)) accountIds.set(login, nextId());
    return accountIds.get(login)!;
  };
  const repos = new Map<string, Repo>(); // "owner/name" lower-cased
  const apps = new Map<string, StoredApp>();
  const installs = new Map<number, FakeInstallation>();
  const pendingCodes = new Map<string, { app: StoredApp }>();
  const tokens = new Map<string, Token>();
  let baseUrl = "";
  let treeLimit: number | null = null;

  // ---- data helpers

  const key = (full: string) => full.toLowerCase();
  const repoOf = (full: string): Repo => {
    const r = repos.get(key(full));
    if (!r) throw new Error(`fake-github: no repository ${full}`);
    return r;
  };
  const full = (r: Repo) => `${r.owner}/${r.name}`;
  const userJson = (login: string, type = "User") => ({
    login,
    id: accountId(login),
    node_id: `N_${accountId(login)}`,
    avatar_url: `${baseUrl}/_avatars/${accountId(login)}`,
    type,
    site_admin: false,
    html_url: `${baseUrl}/${login}`,
  });
  const repoJson = (r: Repo) => ({
    id: r.id,
    node_id: `R_${r.id}`,
    name: r.name,
    full_name: full(r),
    private: r.private,
    owner: userJson(r.owner, r.ownerType),
    html_url: `${baseUrl}/${full(r)}`,
    url: `${baseUrl}/repos/${full(r)}`,
    clone_url: `${baseUrl}/${full(r)}.git`,
    fork: false,
    default_branch: r.defaultBranch,
    // https://docs.github.com/en/rest/repos/repos#get-a-repository: the time of the last push to any branch.
    pushed_at: r.pushedAt,
  });
  const appJson = (a: StoredApp) => ({
    id: a.id,
    slug: a.slug,
    node_id: `A_${a.id}`,
    client_id: a.clientId,
    owner: userJson(a.owner.login, a.owner.type),
    name: a.name,
    description: (a.manifest.description as string | undefined) ?? "",
    external_url: (a.manifest.url as string | undefined) ?? "",
    html_url: `${baseUrl}/apps/${a.slug}`,
    created_at: a.createdAt,
    updated_at: a.createdAt,
    permissions: (a.manifest.default_permissions as Json | undefined) ?? {},
    events: (a.manifest.default_events as string[] | undefined) ?? [],
  });
  const installJson = (i: FakeInstallation) => {
    const a = apps.get(i.appSlug)!;
    return {
      id: i.id,
      account: userJson(i.account, i.accountType),
      repository_selection: i.repositorySelection,
      app_id: a.id,
      app_slug: a.slug,
      target_id: accountId(i.account),
      target_type: i.accountType,
      permissions: (a.manifest.default_permissions as Json | undefined) ?? {},
      events: (a.manifest.default_events as string[] | undefined) ?? [],
      created_at: a.createdAt,
      updated_at: a.createdAt,
      suspended_at: null,
    };
  };
  const covers = (i: FakeInstallation, r: Repo) =>
    i.repositorySelection === "all" ? i.account.toLowerCase() === r.owner.toLowerCase() : i.repositories.map(key).includes(key(full(r)));

  const newCommit = (r: Repo, parent: Commit | null, files: Map<string, Buffer>, message: string): Commit => {
    const date = iso();
    const sha = createHash(r.objectFormat).update(`${full(r)}\n${parent?.sha ?? ""}\n${message}\n${randomBytes(8).toString("hex")}`).digest("hex");
    const c: Commit = { sha, message, parents: parent ? [parent.sha] : [], files, date };
    r.commits.set(sha, c);
    return c;
  };
  const applyChanges = (base: Map<string, Buffer>, changes: FileChanges | undefined) => {
    const next = new Map(base);
    for (const [p, v] of Object.entries(changes ?? {})) {
      if (v === null) next.delete(p);
      else next.set(p, buf(v));
    }
    return next;
  };
  const tip = (r: Repo, branch: string): Commit => {
    const sha = r.branches.get(branch);
    if (!sha) throw new Error(`fake-github: ${full(r)} has no branch ${branch}`);
    return r.commits.get(sha)!;
  };
  const resolveRef = (r: Repo, ref: string): Commit | undefined => {
    const name = ref.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
    const bySha = r.branches.get(name);
    if (bySha) return r.commits.get(bySha);
    if (r.commits.has(ref)) return r.commits.get(ref);
    if (/^[0-9a-f]{7,39}$/.test(ref)) return [...r.commits.values()].find((c) => c.sha.startsWith(ref));
    return undefined;
  };
  const commitJson = (r: Repo, c: Commit) => ({
    sha: c.sha,
    node_id: `C_${c.sha.slice(0, 8)}`,
    url: `${baseUrl}/repos/${full(r)}/commits/${c.sha}`,
    html_url: `${baseUrl}/${full(r)}/commit/${c.sha}`,
    commit: {
      message: c.message,
      author: { name: r.owner, email: `${r.owner}@users.noreply.example`, date: c.date },
      committer: { name: r.owner, email: `${r.owner}@users.noreply.example`, date: c.date },
    },
    author: userJson(r.owner),
    committer: userJson(r.owner),
    parents: c.parents.map((p) => ({ sha: p })),
  });
  const prInfo = (pr: PR): PullRequestInfo => ({
    number: pr.number,
    title: pr.title,
    state: pr.state,
    merged: pr.merged,
    draft: pr.draft,
    base: { ref: pr.baseRef, sha: pr.baseSha },
    head: { ref: pr.headRef, sha: pr.headSha, fork: !!pr.fork, owner: pr.fork?.owner ?? "", repo: pr.fork?.repo ?? "" },
  });
  const getPr = (r: Repo, n: number) => {
    const pr = r.prs.get(n);
    if (!pr) throw new Error(`fake-github: ${full(r)} has no pull request #${n}`);
    return pr;
  };

  // ---- controls

  const makeApp = (manifest: Json, owner: FakeApp["owner"]) => {
    const name = String(manifest.name ?? "fake-app");
    let slug = slugify(name);
    for (let n = 2; apps.has(slug); n++) slug = `${slugify(name)}-${n}`;
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const app = {
      id: nextId(),
      slug,
      name,
      clientId: `Iv1.${randomBytes(8).toString("hex")}`,
      clientSecret: randomBytes(20).toString("hex"),
      webhookSecret: randomBytes(20).toString("hex"),
      pem: privateKey,
      owner,
      manifest,
      createdAt: iso(),
    };
    apps.set(slug, app);
    return app;
  };

  const install = (slug: string, opts: { account?: string; accountType?: "User" | "Organization"; repositories?: string[] } = {}): FakeInstallation => {
    const app = apps.get(slug);
    if (!app) throw new Error(`fake-github: no app ${slug}`);
    const account = opts.account ?? app.owner.login;
    const i: FakeInstallation = {
      id: nextId(),
      appSlug: slug,
      account,
      repositorySelection: opts.repositories ? "selected" : "all",
      repositories: opts.repositories ?? [],
      accountType: opts.accountType ?? (account === app.owner.login ? app.owner.type : "User"),
    };
    installs.set(i.id, i);
    return i;
  };

  const addRepository = (o: AddRepositoryOptions) => {
    const [owner, name] = o.fullName.split("/");
    if (!owner || !name) throw new Error("fake-github: fullName must be owner/name");
    if (repos.has(key(o.fullName))) throw new Error(`fake-github: ${o.fullName} already exists`);
    const files: FileMap = { ...(o.dir ? readDir(o.dir) : {}), ...(o.files ?? {}) };
    const r: Repo = {
      id: nextId(),
      owner,
      name,
      private: o.private ?? true,
      ownerType: o.ownerType ?? "User",
      pushedAt: o.pushedAt ?? iso(),
      defaultBranch: o.defaultBranch ?? "main",
      objectFormat: o.objectFormat ?? "sha1",
      branches: new Map(),
      commits: new Map(),
      pushes: new Map(),
      prs: new Map(),
      nextNumber: 1,
      statuses: [],
      comments: [],
    };
    const c = newCommit(r, null, new Map(Object.entries(files).map(([p, v]) => [p, buf(v)])), o.message ?? "Initial commit");
    r.branches.set(r.defaultBranch, c.sha);
    r.pushes.set(r.defaultBranch, { before: "0".repeat(c.sha.length), after: c.sha, created: true });
    repos.set(key(o.fullName), r);
    return { sha: c.sha };
  };

  const push = (repoName: string, branch: string, o: PushOptions = {}): PushResult => {
    const r = repoOf(repoName);
    const exists = r.branches.has(branch);
    if (!exists && !o.create) throw new Error(`fake-github: ${repoName} has no branch ${branch} (pass create: true)`);
    const parent = tip(r, exists ? branch : r.defaultBranch);
    const c = newCommit(r, parent, applyChanges(parent.files, o.files), o.message ?? `Update ${branch}`);
    const before = exists ? parent.sha : "0".repeat(c.sha.length);
    r.branches.set(branch, c.sha);
    r.pushedAt = iso();
    r.pushes.set(branch, { before, after: c.sha, created: !exists });
    for (const pr of r.prs.values()) {
      if (pr.state === "open" && !pr.fork && pr.headRef === branch) {
        pr.beforeSha = pr.headSha;
        pr.headSha = c.sha;
      }
    }
    return { branch, sha: c.sha, before };
  };

  const pushToFork = (repoName: string, n: number, o: { files?: FileChanges; message?: string } = {}): PushResult => {
    const r = repoOf(repoName);
    const pr = getPr(r, n);
    if (!pr.fork) throw new Error(`fake-github: #${n} is not a fork pull request`);
    const parent = r.commits.get(pr.headSha)!;
    const c = newCommit(r, parent, applyChanges(parent.files, o.files), o.message ?? "Update fork");
    pr.beforeSha = pr.headSha;
    pr.headSha = c.sha;
    return { branch: pr.headRef, sha: c.sha, before: pr.beforeSha };
  };

  const openPullRequest = (repoName: string, o: OpenPullRequestOptions): PullRequestInfo => {
    const r = repoOf(repoName);
    const baseRef = o.base ?? r.defaultBranch;
    const base = tip(r, baseRef);
    let headRef: string;
    let headSha: string;
    let fork: PR["fork"] = null;
    if (o.fork) {
      headRef = o.fork.branch ?? "patch-1";
      const c = newCommit(r, base, applyChanges(base.files, o.fork.files), o.fork.message ?? "Change from fork");
      headSha = c.sha;
      fork = { owner: o.fork.owner, repo: r.name, id: nextId() };
    } else {
      if (!o.branch) throw new Error("fake-github: openPullRequest needs branch or fork");
      headRef = o.branch;
      headSha = tip(r, headRef).sha;
    }
    const number = r.nextNumber++;
    const pr: PR = {
      number,
      id: nextId(),
      title: o.title ?? `Pull request ${number}`,
      state: "open",
      merged: false,
      draft: o.draft ?? false,
      baseRef,
      baseSha: base.sha,
      headRef,
      headSha,
      beforeSha: headSha,
      fork,
      createdAt: iso(),
      closedAt: null,
    };
    r.prs.set(number, pr);
    return prInfo(pr);
  };

  const closePullRequest = (repoName: string, n: number) => {
    const pr = getPr(repoOf(repoName), n);
    pr.state = "closed";
    pr.closedAt = iso();
    return prInfo(pr);
  };

  const mergePullRequest = (repoName: string, n: number) => {
    const r = repoOf(repoName);
    const pr = getPr(r, n);
    const base = tip(r, pr.baseRef);
    const head = r.commits.get(pr.headSha)!;
    const merged = newCommit(r, base, new Map([...base.files, ...head.files]), `Merge pull request #${n} from ${pr.fork?.owner ?? r.owner}/${pr.headRef}`);
    merged.parents.push(head.sha);
    r.branches.set(pr.baseRef, merged.sha);
    r.pushes.set(pr.baseRef, { before: base.sha, after: merged.sha, created: false });
    pr.state = "closed";
    pr.merged = true;
    pr.closedAt = iso();
    return prInfo(pr);
  };

  // ---- webhooks

  const defaultApp = (r: Repo, slug?: string): string => {
    if (slug) return slug;
    const i = [...installs.values()].find((x) => covers(x, r));
    if (!i) throw new Error(`fake-github: no installation covers ${full(r)} (install an app first, or pass opts.app)`);
    return i.appSlug;
  };
  const installationOf = (slug: string, r?: Repo) =>
    [...installs.values()].find((i) => i.appSlug === slug && (!r || covers(i, r)));
  const sender = (r: Repo) => userJson(r.owner);
  const repoPayload = (r: Repo) => ({ ...repoJson(r), pushed_at: iso() });
  const withInstallation = (slug: string, r: Repo) => {
    const i = installationOf(slug, r);
    return i ? { installation: { id: i.id, node_id: `I_${i.id}` } } : {};
  };

  const pushEvent = (repoName: string, branch: string, o: { app?: string } = {}): Delivery => {
    const r = repoOf(repoName);
    const p = r.pushes.get(branch);
    if (!p) throw new Error(`fake-github: no push recorded for ${repoName}@${branch}`);
    const slug = defaultApp(r, o.app);
    const head = r.commits.get(p.after)!;
    const entry = (c: Commit) => ({
      id: c.sha,
      tree_id: sha1(`tree${c.sha}`),
      distinct: true,
      message: c.message,
      timestamp: c.date,
      url: `${baseUrl}/${full(r)}/commit/${c.sha}`,
      author: { name: r.owner, email: `${r.owner}@users.noreply.example`, username: r.owner },
      committer: { name: r.owner, email: `${r.owner}@users.noreply.example`, username: r.owner },
    });
    return {
      id: randomUUID(),
      event: "push",
      appSlug: slug,
      payload: {
        ref: `refs/heads/${branch}`,
        before: p.before,
        after: p.after,
        created: p.created,
        deleted: false,
        forced: false,
        compare: `${baseUrl}/${full(r)}/compare/${p.before.slice(0, 12)}...${p.after.slice(0, 12)}`,
        commits: [entry(head)],
        head_commit: entry(head),
        repository: { ...repoPayload(r), pushed_at: Math.floor(Date.parse(head.date) / 1000) },
        pusher: { name: r.owner, email: `${r.owner}@users.noreply.example` },
        sender: sender(r),
        ...withInstallation(slug, r),
      },
    };
  };

  const pullRequestEvent = (
    repoName: string,
    n: number,
    action: "opened" | "synchronize" | "closed" | "reopened",
    o: { app?: string } = {},
  ): Delivery => {
    const r = repoOf(repoName);
    const pr = getPr(r, n);
    const slug = defaultApp(r, o.app);
    const headRepo = pr.fork
      ? { id: pr.fork.id, name: pr.fork.repo, full_name: `${pr.fork.owner}/${pr.fork.repo}`, private: false, fork: true, owner: userJson(pr.fork.owner) }
      : repoJson(r);
    const headOwner = pr.fork?.owner ?? r.owner;
    return {
      id: randomUUID(),
      event: "pull_request",
      appSlug: slug,
      payload: {
        action,
        number: pr.number,
        pull_request: {
          id: pr.id,
          number: pr.number,
          state: pr.state,
          locked: false,
          title: pr.title,
          draft: pr.draft,
          merged: pr.merged,
          merged_at: pr.merged ? pr.closedAt : null,
          closed_at: pr.closedAt,
          created_at: pr.createdAt,
          html_url: `${baseUrl}/${full(r)}/pull/${pr.number}`,
          url: `${baseUrl}/repos/${full(r)}/pulls/${pr.number}`,
          user: userJson(headOwner),
          head: { label: `${headOwner}:${pr.headRef}`, ref: pr.headRef, sha: pr.headSha, user: userJson(headOwner), repo: headRepo },
          base: { label: `${r.owner}:${pr.baseRef}`, ref: pr.baseRef, sha: pr.baseSha, user: sender(r), repo: repoJson(r) },
        },
        ...(action === "synchronize" ? { before: pr.beforeSha, after: pr.headSha } : {}),
        repository: repoPayload(r),
        sender: sender(r),
        ...withInstallation(slug, r),
      },
    };
  };

  const installationEvent = (id: number, action: "created" | "deleted" = "created"): Delivery => {
    const i = installs.get(id);
    if (!i) throw new Error(`fake-github: no installation ${id}`);
    const repoList = [...repos.values()].filter((r) => covers(i, r));
    return {
      id: randomUUID(),
      event: "installation",
      appSlug: i.appSlug,
      payload: {
        action,
        installation: installJson(i),
        repositories: repoList.map((r) => ({ id: r.id, node_id: `R_${r.id}`, name: r.name, full_name: full(r), private: r.private })),
        sender: userJson(i.account),
      },
    };
  };

  const pingEvent = (slug?: string): Delivery => {
    const a = slug ? apps.get(slug) : [...apps.values()][0];
    if (!a) throw new Error("fake-github: no app registered");
    const hook = (a.manifest.hook_attributes ?? {}) as { url?: string };
    return {
      id: randomUUID(),
      event: "ping",
      appSlug: a.slug,
      payload: {
        zen: "Keep it logically awesome.",
        hook_id: a.id,
        hook: {
          type: "App",
          id: a.id,
          name: "web",
          active: true,
          events: (a.manifest.default_events as string[] | undefined) ?? [],
          config: { content_type: "json", insecure_ssl: "0", url: hook.url ?? "" },
        },
        sender: userJson(a.owner.login, a.owner.type),
      },
    };
  };

  const deliver = (d: Delivery, o: DeliverOptions = {}): Promise<DeliveryResult> => {
    const a = apps.get(d.appSlug);
    if (!a) return Promise.reject(new Error(`fake-github: no app ${d.appSlug}`));
    const target = o.url ?? (a.manifest.hook_attributes as { url?: string } | undefined)?.url;
    if (!target) return Promise.reject(new Error("fake-github: no webhook url (the manifest has no hook_attributes.url; pass opts.url)"));
    const body = JSON.stringify(d.payload);
    const mode = o.signature ?? "valid";
    const secret = mode === "bad" ? "not-the-webhook-secret" : a.webhookSecret;
    const headers: Record<string, string | number> = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
      "User-Agent": "GitHub-Hookshot/fake",
      Accept: "*/*",
      "X-GitHub-Event": d.event,
      "X-GitHub-Delivery": d.id,
      "X-GitHub-Hook-ID": a.id,
      "X-GitHub-Hook-Installation-Target-ID": a.id,
      "X-GitHub-Hook-Installation-Target-Type": "integration",
    };
    if (mode !== "none") {
      headers["X-Hub-Signature"] = hmac("sha1", secret, body);
      headers["X-Hub-Signature-256"] = hmac("sha256", secret, body);
    }
    return new Promise((resolve, reject) => {
      const req = httpRequest(target, { method: "POST", headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ delivery: d, status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
      });
      req.on("error", reject);
      req.end(body);
    });
  };

  // ---- HTTP

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(text),
      "X-GitHub-Request-Id": randomUUID(),
      ...headers,
    });
    res.end(text);
  };

  const bearer = (req: IncomingMessage) => /^(?:bearer|token)\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];

  /** GitHub's app authentication: an RS256 JWT signed by the app's key, `iss` the app, `exp` in the future (at most 10 minutes). */
  const authApp = (req: IncomingMessage) => {
    const jwt = bearer(req);
    const parts = jwt?.split(".");
    const undecodable = new HttpError(401, "A JSON web token could not be decoded");
    if (!parts || parts.length !== 3) throw undecodable;
    let header: { alg?: string };
    let claims: { iss?: unknown; exp?: unknown; iat?: unknown };
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString());
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
    } catch {
      throw undecodable;
    }
    const app = [...apps.values()].find((a) => String(a.id) === String(claims.iss) || a.clientId === claims.iss);
    if (header.alg !== "RS256" || !app) throw undecodable;
    const ok = createVerify("RSA-SHA256")
      .update(`${parts[0]}.${parts[1]}`)
      .verify(createPublicKey(app.pem), Buffer.from(parts[2]!, "base64url"));
    if (!ok) throw undecodable;
    const now = Date.now() / 1000;
    if (typeof claims.exp !== "number" || claims.exp <= now)
      throw new HttpError(401, "'Expiration time' claim ('exp') must be a numerical value representing the future time at which the assertion expires");
    if (claims.exp > now + 600 + 5)
      throw new HttpError(401, "'Expiration time' claim ('exp') is too far in the future");
    if (typeof claims.iat !== "number" || claims.iat > now + 5)
      throw new HttpError(401, "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued");
    return app;
  };

  const authInstallation = (req: IncomingMessage) => {
    const t = tokens.get(bearer(req) ?? "");
    if (!t || t.expired || t.expiresAt <= Date.now()) throw new HttpError(401, "Bad credentials");
    const inst = installs.get(t.installationId)!;
    return { inst, app: apps.get(inst.appSlug)! };
  };

  const need = (app: FakeApp, scope: string, level: "read" | "write") => {
    if (scope === "metadata") return;
    const have = ((app.manifest.default_permissions ?? {}) as Record<string, keyof typeof LEVEL>)[scope];
    if (!have || LEVEL[have] < LEVEL[level]) throw new HttpError(403, "Resource not accessible by integration");
  };

  const repoFor = (auth: { inst: FakeInstallation }, owner: string, name: string): Repo => {
    const r = repos.get(key(`${owner}/${name}`));
    if (!r || !covers(auth.inst, r)) throw new HttpError(404, "Not Found");
    return r;
  };

  type Ctx = { req: IncomingMessage; res: ServerResponse; m: string[]; url: URL; body: Json };
  type Handler = (c: Ctx) => void;
  const routes: [string, RegExp, Handler][] = [];
  const route = (method: string, pattern: string, h: Handler) =>
    routes.push([method, new RegExp(`^${pattern.replace(/\{(\w+)\*\}/g, "(.+)").replace(/\{(\w+)\}/g, "([^/]+)")}$`), h]);

  // Manifest flow pages (github.com)
  const registerFromForm = (c: Ctx, org?: string) => {
    let manifest: Json;
    try {
      manifest = JSON.parse(String(c.body.manifest ?? ""));
    } catch {
      throw new HttpError(422, "Invalid manifest: not JSON");
    }
    const redirect = manifest.redirect_url;
    if (typeof redirect !== "string" || typeof manifest.url !== "string") throw new HttpError(422, "Invalid manifest: url and redirect_url are required");
    const app = makeApp(manifest, org ? { login: org, type: "Organization" } : { login: "fake-user", type: "User" });
    const code = randomBytes(10).toString("hex");
    pendingCodes.set(code, { app });
    const to = new URL(redirect);
    to.searchParams.set("code", code);
    const state = c.url.searchParams.get("state") ?? (c.body.state as string | undefined);
    if (state) to.searchParams.set("state", state);
    send(c.res, 302, undefined, { Location: to.toString() });
  };
  route("POST", "/settings/apps/new", (c) => registerFromForm(c));
  route("POST", "/organizations/{org}/settings/apps/new", (c) => registerFromForm(c, c.m[1]));

  route("POST", "/app-manifests/{code}/conversions", (c) => {
    const pending = pendingCodes.get(c.m[1]!);
    if (!pending) throw new HttpError(404, "Not Found");
    pendingCodes.delete(c.m[1]!);
    const a = pending.app;
    send(c.res, 201, {
      ...appJson(a),
      client_id: a.clientId,
      client_secret: a.clientSecret,
      webhook_secret: a.webhookSecret,
      pem: a.pem,
    });
  });

  route("GET", "/apps/{slug}/installations/new", (c) => {
    const slug = c.m[1]!;
    const app = apps.get(slug);
    if (!app) throw new HttpError(404, "Not Found");
    const account = c.url.searchParams.get("account") ?? app.owner.login;
    const list = c.url.searchParams.get("repositories");
    const inst = install(slug, { account, ...(c.url.searchParams.get("type") === "Organization" ? { accountType: "Organization" as const } : {}), ...(list ? { repositories: list.split(",").filter(Boolean) } : {}) });
    const setup = app.manifest.setup_url;
    if (typeof setup !== "string") return send(c.res, 200, "<html><body>Installed.</body></html>");
    const to = new URL(setup);
    to.searchParams.set("installation_id", String(inst.id));
    to.searchParams.set("setup_action", "install");
    const state = c.url.searchParams.get("state");
    if (state) to.searchParams.set("state", state);
    send(c.res, 302, undefined, { Location: to.toString() });
  });

  // App (JWT) endpoints
  route("GET", "/app", (c) => send(c.res, 200, appJson(authApp(c.req))));
  route("GET", "/app/installations", (c) => {
    const app = authApp(c.req);
    send(c.res, 200, [...installs.values()].filter((i) => i.appSlug === app.slug).map(installJson));
  });
  route("POST", "/app/installations/{id}/access_tokens", (c) => {
    const app = authApp(c.req);
    const inst = installs.get(Number(c.m[1]));
    if (!inst || inst.appSlug !== app.slug) throw new HttpError(404, "Not Found");
    const token = `ghs_${randomBytes(18).toString("hex")}`;
    const expiresAt = Date.now() + 3600_000;
    tokens.set(token, { installationId: inst.id, expired: false, expiresAt });
    send(c.res, 201, {
      token,
      expires_at: iso(expiresAt),
      permissions: (app.manifest.default_permissions as Json | undefined) ?? {},
      repository_selection: inst.repositorySelection,
    });
  });

  // Installation (token) endpoints
  route("GET", "/installation/repositories", (c) => {
    const a = authInstallation(c.req);
    const list = [...repos.values()].filter((r) => covers(a.inst, r));
    const perPage = Math.min(100, Number(c.url.searchParams.get("per_page") ?? 30));
    const page = Math.max(1, Number(c.url.searchParams.get("page") ?? 1));
    send(c.res, 200, { total_count: list.length, repository_selection: a.inst.repositorySelection, repositories: list.slice((page - 1) * perPage, page * perPage).map(repoJson) });
  });
  route("GET", "/repos/{owner}/{repo}", (c) => send(c.res, 200, repoJson(repoFor(authInstallation(c.req), c.m[1]!, c.m[2]!))));
  route("GET", "/repos/{owner}/{repo}/branches/{branch}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const name = decodeURIComponent(c.m[3]!);
    const sha = r.branches.get(name);
    if (!sha) throw new HttpError(404, "Branch not found");
    send(c.res, 200, { name, commit: commitJson(r, r.commits.get(sha)!), protected: false });
  });
  // https://docs.github.com/en/rest/branches/branches#list-branches
  route("GET", "/repos/{owner}/{repo}/branches", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const perPage = Math.min(100, Number(c.url.searchParams.get("per_page") ?? 30));
    const page = Math.max(1, Number(c.url.searchParams.get("page") ?? 1));
    const names = [...r.branches.keys()].sort();
    send(c.res, 200, names.slice((page - 1) * perPage, page * perPage).map((name) => ({ name, commit: { sha: r.branches.get(name)!, url: `${baseUrl}/repos/${full(r)}/commits/${r.branches.get(name)}` }, protected: false })));
  });
  // https://docs.github.com/en/rest/git/trees#get-a-tree : the ref is a tree or commit sha (a branch name works here too). Without `recursive`, only the top level.
  route("GET", "/repos/{owner}/{repo}/git/trees/{ref}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const commit = resolveRef(r, decodeURIComponent(c.m[3]!));
    if (!commit) throw new HttpError(404, "Not Found");
    const recursive = c.url.searchParams.has("recursive");
    const entries: { path: string; mode: string; type: "blob" | "tree"; sha: string; size?: number; url: string }[] = [];
    const dirs = new Set<string>();
    for (const p of commit.files.keys()) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
    }
    for (const d of dirs) entries.push({ path: d, mode: "040000", type: "tree", sha: sha1(`tree ${d}`), url: `${baseUrl}/repos/${full(r)}/git/trees/${sha1(`tree ${d}`)}` });
    for (const [p, body] of commit.files) entries.push({ path: p, mode: "100644", type: "blob", sha: sha1(body), size: body.length, url: `${baseUrl}/repos/${full(r)}/git/blobs/${sha1(body)}` });
    entries.sort((x, y) => (x.path < y.path ? -1 : 1));
    const shown = recursive ? entries : entries.filter((e) => !e.path.includes("/"));
    const truncated = treeLimit !== null && shown.length > treeLimit;
    send(c.res, 200, { sha: sha1(`tree ${commit.sha}`), url: `${baseUrl}/repos/${full(r)}/git/trees/${commit.sha}`, tree: truncated ? shown.slice(0, treeLimit!) : shown, truncated });
  });
  // https://docs.github.com/en/rest/repos/contents#get-repository-content : a file is an object with base64 `content` (wrapped at 60 characters), a folder an array.
  route("GET", "/repos/{owner}/{repo}/contents/{path*}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const ref = c.url.searchParams.get("ref");
    const commit = ref ? resolveRef(r, ref) : tip(r, r.defaultBranch);
    if (!commit) throw new HttpError(404, `No commit found for the ref ${ref}`);
    const path = decodeURIComponent(c.m[3]!).replace(/\/+$/, "");
    const meta = (p: string, type: "file" | "dir", body?: Buffer) => ({
      type, name: p.split("/").pop(), path: p, sha: sha1(body ?? `tree ${p}`), size: body?.length ?? 0,
      url: `${baseUrl}/repos/${full(r)}/contents/${p}?ref=${commit.sha}`, html_url: `${baseUrl}/${full(r)}/blob/${commit.sha}/${p}`,
    });
    const file = commit.files.get(path);
    if (file) {
      send(c.res, 200, { ...meta(path, "file", file), encoding: "base64", content: `${(file.toString("base64").match(/.{1,60}/g) ?? []).join("\n")}\n` });
      return;
    }
    const prefix = `${path}/`;
    const kids = new Map<string, "file" | "dir">();
    for (const p of commit.files.keys()) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      kids.set(`${prefix}${rest.split("/")[0]!}`, rest.includes("/") ? "dir" : "file");
    }
    if (!kids.size) throw new HttpError(404, "Not Found");
    send(c.res, 200, [...kids].sort(([x], [y]) => (x < y ? -1 : 1)).map(([p, t]) => meta(p, t, t === "file" ? commit.files.get(p) : undefined)));
  });
  route("GET", "/repos/{owner}/{repo}/commits/{ref}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const ref = decodeURIComponent(c.m[3]!);
    const commit = resolveRef(r, ref);
    if (!commit) throw new HttpError(422, `No commit found for SHA: ${ref}`);
    send(c.res, 200, commitJson(r, commit));
  });
  route("GET", "/repos/{owner}/{repo}/tarball/{ref}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const ref = decodeURIComponent(c.m[3]!);
    const commit = resolveRef(r, ref);
    if (!commit) throw new HttpError(404, "Not Found");
    send(c.res, 302, undefined, { Location: `${baseUrl}/_codeload/${full(r)}/legacy.tar.gz/${commit.sha}` });
  });
  route("GET", "/repos/{owner}/{repo}/tarball", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "contents", "read");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    send(c.res, 302, undefined, { Location: `${baseUrl}/_codeload/${full(r)}/legacy.tar.gz/${tip(r, r.defaultBranch).sha}` });
  });
  // codeload.github.com: the redirect target. The real one carries a token in the URL; the fake needs none.
  route("GET", "/_codeload/{owner}/{repo}/legacy.tar.gz/{sha}", (c) => {
    const r = repos.get(key(`${c.m[1]}/${c.m[2]}`));
    const commit = r?.commits.get(c.m[3]!);
    if (!r || !commit) throw new HttpError(404, "Not Found");
    const data = commitTarball(`${r.owner}-${r.name}-${commit.sha.slice(0, 7)}`, commit);
    c.res.writeHead(200, {
      "Content-Type": "application/x-gzip",
      "Content-Length": data.length,
      "Content-Disposition": `attachment; filename=${r.owner}-${r.name}-${commit.sha.slice(0, 7)}.tar.gz`,
    });
    c.res.end(data);
  });
  route("POST", "/repos/{owner}/{repo}/statuses/{sha}", (c) => {
    const a = authInstallation(c.req);
    need(a.app, "statuses", "write");
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const commit = resolveRef(r, c.m[3]!);
    if (!commit) throw new HttpError(422, `No commit found for SHA: ${c.m[3]}`);
    const state = c.body.state;
    if (!["error", "failure", "pending", "success"].includes(String(state)))
      throw new HttpError(422, "Validation Failed", [{ resource: "Status", code: "invalid", field: "state" }]);
    const s: RecordedStatus = {
      id: nextId(),
      sha: commit.sha,
      state: String(state),
      context: typeof c.body.context === "string" ? c.body.context : "default",
      description: typeof c.body.description === "string" ? c.body.description : null,
      target_url: typeof c.body.target_url === "string" ? c.body.target_url : null,
    };
    r.statuses.push(s);
    send(c.res, 201, {
      url: `${baseUrl}/repos/${full(r)}/statuses/${commit.sha}`,
      id: s.id,
      node_id: `S_${s.id}`,
      state: s.state,
      description: s.description,
      target_url: s.target_url,
      context: s.context,
      created_at: iso(),
      updated_at: iso(),
      creator: userJson(a.app.slug + "[bot]", "Bot"),
    });
  });
  const commentJson = (r: Repo, cm: RecordedComment, app: FakeApp) => ({
    url: `${baseUrl}/repos/${full(r)}/issues/comments/${cm.id}`,
    html_url: `${baseUrl}/${full(r)}/pull/${cm.issue}#issuecomment-${cm.id}`,
    issue_url: `${baseUrl}/repos/${full(r)}/issues/${cm.issue}`,
    id: cm.id,
    node_id: `IC_${cm.id}`,
    user: userJson(`${app.slug}[bot]`, "Bot"),
    created_at: iso(),
    updated_at: iso(),
    body: cm.body,
  });
  route("POST", "/repos/{owner}/{repo}/issues/{number}/comments", (c) => {
    const a = authInstallation(c.req);
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const n = Number(c.m[3]);
    if (!r.prs.has(n)) throw new HttpError(404, "Not Found");
    try {
      need(a.app, "pull_requests", "write");
    } catch {
      need(a.app, "issues", "write");
    }
    if (typeof c.body.body !== "string" || !c.body.body) throw new HttpError(422, "Validation Failed", [{ resource: "IssueComment", code: "missing_field", field: "body" }]);
    const cm: RecordedComment = { id: nextId(), issue: n, body: c.body.body, history: [] };
    r.comments.push(cm);
    send(c.res, 201, commentJson(r, cm, a.app));
  });
  route("GET", "/repos/{owner}/{repo}/issues/{number}/comments", (c) => {
    const a = authInstallation(c.req);
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const n = Number(c.m[3]);
    if (!r.prs.has(n)) throw new HttpError(404, "Not Found");
    const perPage = Math.min(100, Number(c.url.searchParams.get("per_page")) || 30);
    const page = Math.max(1, Number(c.url.searchParams.get("page")) || 1);
    send(c.res, 200, r.comments.filter((x) => x.issue === n).slice((page - 1) * perPage, page * perPage).map((x) => commentJson(r, x, a.app)));
  });
  route("PATCH", "/repos/{owner}/{repo}/issues/comments/{id}", (c) => {
    const a = authInstallation(c.req);
    const r = repoFor(a, c.m[1]!, c.m[2]!);
    const cm = r.comments.find((x) => x.id === Number(c.m[3]));
    if (!cm) throw new HttpError(404, "Not Found");
    if (typeof c.body.body !== "string" || !c.body.body) throw new HttpError(422, "Validation Failed", [{ resource: "IssueComment", code: "missing_field", field: "body" }]);
    cm.history.push(cm.body);
    cm.body = c.body.body;
    send(c.res, 200, commentJson(r, cm, a.app));
  });

  const readBody = (req: IncomingMessage): Promise<Json> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("error", reject);
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        if (!text) return resolve({});
        try {
          if ((req.headers["content-type"] ?? "").includes("application/x-www-form-urlencoded"))
            return resolve(Object.fromEntries(new URLSearchParams(text)));
          resolve(JSON.parse(text) as Json);
        } catch {
          reject(new HttpError(400, "Problems parsing JSON"));
        }
      });
    });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", baseUrl);
        const body = await readBody(req);
        for (const [method, re, h] of routes) {
          const m = req.method === method ? re.exec(url.pathname) : null;
          if (m) return h({ req, res, m, url, body });
        }
        throw new HttpError(404, "Not Found");
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        send(res, e.status, { message: e.message, documentation_url: DOCS, ...(e.errors ? { errors: e.errors } : {}) });
      }
    })().catch((e: unknown) => send(res, 500, { message: String(e), documentation_url: DOCS }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const bySlug = (slug: string) => {
    const a = apps.get(slug);
    if (!a) throw new Error(`fake-github: no app ${slug}`);
    return a;
  };

  return {
    url: baseUrl,
    close: () =>
      new Promise<void>((ok, fail) => {
        server.closeAllConnections();
        server.close((e) => (e ? fail(e) : ok()));
      }),
    app: bySlug,
    apps: () => [...apps.values()],
    installations: () => [...installs.values()],
    install,
    limitTree: (n) => { treeLimit = n; },
    expireInstallationTokens: () => tokens.forEach((t) => (t.expired = true)),
    addRepository,
    push,
    pushToFork,
    openPullRequest,
    closePullRequest,
    mergePullRequest,
    pullRequest: (repo, n) => prInfo(getPr(repoOf(repo), n)),
    branchSha: (repo, branch) => tip(repoOf(repo), branch).sha,
    pushEvent,
    pullRequestEvent,
    installationEvent,
    pingEvent,
    deliver,
    statuses: (repo, sha) => repoOf(repo).statuses.filter((s) => !sha || s.sha === sha),
    comments: (repo, issue) => repoOf(repo).comments.filter((c) => issue === undefined || c.issue === issue),
  };
}
