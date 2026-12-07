import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { brand } from "@onenomad/schema/brand";
import { isLocalPath, type GitConnectionStatus, type GithubInstallStart, type GithubManifestStart, type GithubRepository } from "@onenomad/schema/entities/git-connection";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { recordAudit } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import { gitConnection, gitInstallation, githubManifestState } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { forgetInstallationTokens, githubClient, githubFetch, githubUrls } from "./client.ts";

// Connect GitHub (F5, first half): this install registers its own GitHub App through GitHub's manifest flow.
//   1. beginManifest: the owner gets the manifest and a single-use `state`; the browser POSTs them to GitHub.
//   2. GitHub redirects to the callback (completeManifest): the `state` is checked, the one-time code is exchanged for the
//      app's credentials, which are stored encrypted, and the browser goes on to GitHub's install page.
//   3. After the install GitHub redirects to the setup address (recordInstallation): GitHub is asked, as the app, whether
//      the installation is real; it is recorded and the browser returns to the dashboard.
// Webhooks (task 2.10) arrive at POST {publicUrl}/v1/github/webhook, the address the manifest names (webhooks.ts).

export const STATE_TTL_MS = 10 * 60_000;
export const webhookPath = "/v1/github/webhook";
export const callbackPath = "/v1/github/manifest/callback";
export const setupPath = "/v1/github/setup";
const GITHUB_APP_NAME_MAX = 34;
const PAGE_SIZE = 100;
// shortcut: at most 1000 repositories are listed (ten pages per installation); a paged route when someone has more.
const MAX_PAGES = 10;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export const needsHttps = (deps: Pick<Deps, "config">): boolean => new URL(deps.config.publicBaseUrl).protocol !== "https:";

/** Names must be unique across all of GitHub: the product name with this server's host, or, when that is too long, with a short hash of the host. */
export function appNameFor(publicBaseUrl: string): string {
  const host = new URL(publicBaseUrl).host;
  const named = `${brand.productName} (${host})`;
  return named.length <= GITHUB_APP_NAME_MAX ? named : `${brand.productName} ${sha256(host).slice(0, 6)}`;
}

export function manifestFor(publicBaseUrl: string): Record<string, unknown> {
  const origin = new URL(publicBaseUrl).origin;
  return {
    name: appNameFor(publicBaseUrl),
    url: origin,
    hook_attributes: { url: `${origin}${webhookPath}`, active: true },
    redirect_url: `${origin}${callbackPath}`,
    setup_url: `${origin}${setupPath}`,
    setup_on_update: true,
    // Public, so the app can be installed on an organisation as well as on its owner's account (a private app only on the owner's). Because
    // anyone can then install it, an installation counts only when finished through the setup address (see issueInstallState).
    public: true,
    default_permissions: { contents: "read", metadata: "read", statuses: "write", pull_requests: "write" },
    default_events: ["push", "pull_request"],
  };
}

const connectionOf = async (deps: Pick<Deps, "db">, organisationId: string) =>
  (await deps.db.select().from(gitConnection).where(eq(gitConnection.organisationId, organisationId)))[0];

/** Refuses what would make the flow fail later: no https, or a connection already there (replacing one is a removal first). Cheap: call it before a dry run's answer too. */
export async function assertCanStart(deps: Pick<Deps, "db" | "config">, organisationId: string): Promise<void> {
  if (needsHttps(deps)) throw new ApiException(apiError("github_needs_https"));
  if (await connectionOf(deps, organisationId)) {
    throw new ApiException(apiError("conflict", { reason: "github_connected" }, {
      message: "GitHub is already connected to this server.",
      hint: "Remove the connection first (it also asks you to delete the app on GitHub), then connect again.",
    }));
  }
}

export interface RequestInfo { ip?: string | null }

// An install is recorded only when someone Basecamp knows finishes it here. The app is public (anyone on GitHub can install it), so GitHub's
// own word is not enough: Basecamp issues a `state` for the install (installUrl below), GitHub hands it back to the setup address, and the setup
// address needs both that state and a signed-in session of the person it was issued to. The state is single use (deleting it is the check), valid
// half an hour (GitHub's login, a second factor or an organisation's approval can take a while), and only its hash is stored. Its hash is
// salted differently from a manifest state, so one can never stand in for the other.
// Where the browser returns afterwards (`next`, a path on this server) travels in the state as `<random>.<next as base64url>`; the hash covers it,
// so it cannot be changed on the way. Anything that does not check out sends the browser to `/`: a bad `next` never becomes a redirect.
export const INSTALL_STATE_TTL_MS = 30 * 60_000;
const installHash = (state: string) => sha256(`install:${state}`);

const nextOfState = (state: string): string | null => {
  const at = state.indexOf(".");
  if (at < 1) return null;
  const next = Buffer.from(state.slice(at + 1), "base64url").toString();
  return isLocalPath(next) ? next : null;
};

async function issueInstallState(deps: Pick<Deps, "db" | "clock">, principal: Principal, next: string | null | undefined): Promise<{ state: string; expiresAt: Date }> {
  const state = randomBytes(24).toString("base64url") + (next && isLocalPath(next) ? `.${Buffer.from(next).toString("base64url")}` : "");
  const now = deps.clock();
  const expiresAt = new Date(now.getTime() + INSTALL_STATE_TTL_MS);
  await deps.db.delete(githubManifestState).where(lt(githubManifestState.expiresAt, now));
  await deps.db.insert(githubManifestState).values({ stateHash: installHash(state), organisationId: principal.organisationId, userId: principal.userId, expiresAt });
  return { state, expiresAt };
}

/** Step 1. `principal` must be the owner (the caller authorises). The state is bound to this person and used once. `info.next`: where to return after the install. */
export async function beginManifest(deps: Deps, principal: Principal, organisation: string | undefined, info: RequestInfo & { next?: string } = {}): Promise<GithubManifestStart> {
  await assertCanStart(deps, principal.organisationId);
  const next = info.next !== undefined && isLocalPath(info.next) ? info.next : undefined;
  const state = randomBytes(24).toString("base64url") + (next ? `.${Buffer.from(next).toString("base64url")}` : "");
  const now = deps.clock();
  const expiresAt = new Date(now.getTime() + STATE_TTL_MS);
  const { web } = githubUrls(deps.config);
  await deps.db.transaction(async (tx) => {
    await tx.delete(githubManifestState).where(lt(githubManifestState.expiresAt, now));
    await tx.insert(githubManifestState).values({ stateHash: sha256(state), organisationId: principal.organisationId, userId: principal.userId, expiresAt });
    await recordAudit(tx, {
      by: principal, action: "github.connect_start", target: { type: "git_connection", id: principal.organisationId }, organisationId: principal.organisationId,
      detail: { organisation: organisation ?? null }, ip: info.ip,
    });
  });
  const base = organisation ? `${web}/organizations/${encodeURIComponent(organisation)}/settings/apps/new` : `${web}/settings/apps/new`;
  return {
    postUrl: `${base}?state=${encodeURIComponent(state)}`,
    formField: "manifest",
    manifest: manifestFor(deps.config.publicBaseUrl) as GithubManifestStart["manifest"],
    state,
    expiresAt: expiresAt.toISOString(),
  };
}

const badState = () => new ApiException(apiError("validation_failed", { reason: "bad_state", field: "state" }, {
  message: "This GitHub step is not valid: it was already used, has expired (they last ten minutes), or was started by someone else.",
  hint: "Start again with Connect GitHub in the dashboard.",
}));

// What the code exchange returns, trimmed to what is kept. https://docs.github.com/en/rest/apps/apps#create-a-github-app-from-a-manifest
const conversion = z.object({
  id: z.number().int(),
  slug: z.string().min(1),
  name: z.string(),
  html_url: z.string(),
  client_id: z.string(),
  client_secret: z.string(),
  webhook_secret: z.string(),
  pem: z.string(),
  owner: z.object({ login: z.string(), type: z.string() }),
});

/** Step 2: returns where the browser goes next, GitHub's page for installing the new app. */
export async function completeManifest(deps: Deps, principal: Principal, q: { code: string; state: string }, info: RequestInfo = {}): Promise<{ installUrl: string }> {
  // Deleting is the check: a state works once, even when the rest of this fails.
  const [used] = await deps.db.delete(githubManifestState).where(eq(githubManifestState.stateHash, sha256(q.state))).returning();
  if (!used || used.expiresAt.getTime() <= deps.clock().getTime() || used.userId !== principal.userId || used.organisationId !== principal.organisationId) throw badState();
  await assertCanStart(deps, principal.organisationId);

  const raw = await githubFetch<unknown>(deps, null, "POST", `/app-manifests/${encodeURIComponent(q.code)}/conversions`);
  const parsed = conversion.safeParse(raw);
  if (!parsed.success) throw new ApiException(apiError("github_error", undefined, { message: "GitHub's answer to the app registration was not what was expected." }));
  const app = parsed.data;

  const id = newId(idPrefixes.gitConnection);
  try {
    await deps.db.transaction(async (tx) => {
      await tx.insert(gitConnection).values({
        id, organisationId: principal.organisationId, githubAppId: String(app.id), slug: app.slug, name: app.name, htmlUrl: app.html_url,
        ownerLogin: app.owner.login, ownerType: app.owner.type, clientId: app.client_id,
        clientSecret: encrypt(app.client_secret, deps.key), webhookSecret: encrypt(app.webhook_secret, deps.key), privateKey: encrypt(app.pem, deps.key),
        createdByUserId: principal.userId,
      });
      await recordAudit(tx, {
        by: principal, action: "github.connect", target: { type: "git_connection", id }, organisationId: principal.organisationId,
        detail: { app: app.slug, appId: String(app.id), owner: app.owner.login }, ip: info.ip,
      });
    });
  } catch (e) {
    // Two callbacks at once: the unique index lets one in.
    if ((e as { cause?: { code?: string } }).cause?.code === "23505") await assertCanStart(deps, principal.organisationId);
    throw e;
  }
  const { state } = await issueInstallState(deps, principal, nextOfState(q.state));
  return { installUrl: `${githubUrls(deps.config).web}/apps/${encodeURIComponent(app.slug)}/installations/new?state=${encodeURIComponent(state)}` };
}

export const publicAppNote = "An organisation can install the app only when it is public. If GitHub says the app cannot be installed there, make it public: on GitHub open the app's settings (the link in Settings > GitHub), then Advanced, then Make public. GitHub has no API for this, and it does not say through its API whether the app is public, so this note is always shown.";

/**
 * Starts an install on another account or organisation (or more repositories of one): issues the single-use state and returns GitHub's install page
 * carrying it; GitHub brings the state back to the setup address, which records the installation. `not_found` when GitHub is not connected.
 */
export async function beginInstall(deps: Deps, principal: Principal, next: string | undefined, info: RequestInfo = {}): Promise<GithubInstallStart> {
  const c = (await connectionStatus(deps, principal.organisationId)).connection;
  if (!c) throw new ApiException(apiError("not_found", { reason: "github_not_connected" }, { message: "GitHub is not connected to this server.", hint: "The owner connects it first." }));
  const { state, expiresAt } = await issueInstallState(deps, principal, next);
  await recordAudit(deps.db, {
    by: principal, action: "github.install_start", target: { type: "git_connection", id: c.id }, organisationId: principal.organisationId, ip: info.ip,
  });
  return { installUrl: `${c.installUrl}?state=${encodeURIComponent(state)}`, expiresAt: expiresAt.toISOString(), note: publicAppNote };
}

const installationFromGitHub = z.object({
  id: z.number().int(),
  account: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
  target_type: z.string().optional(),
  repository_selection: z.enum(["all", "selected"]),
});

const badInstallState = () => new ApiException(apiError("validation_failed", { reason: "bad_state", field: "state" }, {
  message: "This GitHub install was not started here, was already used, has expired (they last half an hour), or was started by someone else, so it is not recorded.",
  hint: "Start again with Install on another account or organisation in the dashboard.",
}));

/**
 * Step 3: the installation id comes in the query string, which anyone can write, and the app is public, so anyone can install it: the install
 * counts only with a `state` issued here to this person, used once (see issueInstallState). Then GitHub is asked, as the app, whether
 * it is one of the app's installations, and what it is. Returns where the browser goes next (`next`, or null for the dashboard).
 * Throws `bad_state` for a state that is missing, used, expired or someone else's, and `github_error` for an installation GitHub does not list.
 */
export async function recordInstallation(deps: Deps, principal: Principal, installationId: number, state: string | undefined, info: RequestInfo = {}): Promise<string | null> {
  // Deleting is the check: a state works once, even when the rest of this fails.
  const [used] = state ? await deps.db.delete(githubManifestState).where(eq(githubManifestState.stateHash, installHash(state))).returning() : [];
  if (!used || used.expiresAt.getTime() <= deps.clock().getTime() || used.userId !== principal.userId || used.organisationId !== principal.organisationId) throw badInstallState();
  const gh = await githubClient(deps, principal.organisationId);
  let found: z.infer<typeof installationFromGitHub> | undefined;
  for (let page = 1; page <= MAX_PAGES && !found; page++) {
    const list = await gh.app<unknown[]>("GET", "/app/installations", { query: { per_page: PAGE_SIZE, page } });
    found = list.map((i) => installationFromGitHub.safeParse(i)).flatMap((r) => (r.success ? [r.data] : [])).find((i) => i.id === installationId);
    if (list.length < PAGE_SIZE) break;
  }
  if (!found?.account) {
    throw new ApiException(apiError("github_error", undefined, {
      message: "GitHub does not list that installation for this server's app.",
      hint: "Install the app again from the dashboard (Connect GitHub), or check that the link you followed came from GitHub.",
    }));
  }
  const values = { accountLogin: found.account.login, accountType: found.account.type ?? found.target_type ?? "User", repositorySelection: found.repository_selection };
  await deps.db.transaction(async (tx) => {
    const [row] = await tx.insert(gitInstallation).values({
      id: newId(idPrefixes.gitInstallation), organisationId: principal.organisationId, connectionId: gh.connectionId, installationId, ...values,
    }).onConflictDoUpdate({ target: [gitInstallation.connectionId, gitInstallation.installationId], set: { ...values, removedAt: null } }).returning();
    await recordAudit(tx, {
      by: principal, action: "github.install", target: { type: "git_installation", id: row!.id }, organisationId: principal.organisationId,
      detail: { installationId, account: values.accountLogin, repositorySelection: values.repositorySelection }, ip: info.ip,
    });
  });
  return state ? nextOfState(state) : null;
}

const settingsUrlOf = (web: string, c: { ownerLogin: string; ownerType: string; slug: string }) =>
  c.ownerType === "Organization" ? `${web}/organizations/${encodeURIComponent(c.ownerLogin)}/settings/apps/${c.slug}` : `${web}/settings/apps/${c.slug}`;

/** The connection as the API shows it. No credential is read into it. */
export async function connectionStatus(deps: Pick<Deps, "db" | "config">, organisationId: string): Promise<GitConnectionStatus> {
  const { web } = githubUrls(deps.config);
  const [c] = await deps.db.select({
    id: gitConnection.id, githubAppId: gitConnection.githubAppId, slug: gitConnection.slug, name: gitConnection.name, htmlUrl: gitConnection.htmlUrl,
    ownerLogin: gitConnection.ownerLogin, ownerType: gitConnection.ownerType, createdAt: gitConnection.createdAt,
  }).from(gitConnection).where(eq(gitConnection.organisationId, organisationId));
  const installs = c ? await deps.db.select().from(gitInstallation).where(and(eq(gitInstallation.connectionId, c.id), isNull(gitInstallation.removedAt))).orderBy(asc(gitInstallation.createdAt), asc(gitInstallation.id)) : [];
  return {
    connected: !!c,
    needsHttps: needsHttps(deps),
    connection: c ? {
      id: c.id as NonNullable<GitConnectionStatus["connection"]>["id"], appId: c.githubAppId, slug: c.slug, name: c.name, htmlUrl: c.htmlUrl,
      settingsUrl: settingsUrlOf(web, c), installUrl: `${web}/apps/${c.slug}/installations/new`,
      webhookUrl: `${new URL(deps.config.publicBaseUrl).origin}${webhookPath}`, createdAt: c.createdAt.toISOString(),
    } : null,
    installations: installs.map((i) => ({
      id: i.id as GitConnectionStatus["installations"][number]["id"], installationId: i.installationId,
      account: { login: i.accountLogin, type: i.accountType, avatarUrl: `${web}/${encodeURIComponent(i.accountLogin)}.png` },
      settingsUrl: i.accountType === "Organization" ? `${web}/organizations/${encodeURIComponent(i.accountLogin)}/settings/installations/${i.installationId}` : `${web}/settings/installations/${i.installationId}`,
      repositorySelection: i.repositorySelection, createdAt: i.createdAt.toISOString(),
    })),
  };
}

// https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation (`pushed_at` and `owner` as in a repository object)
const repositoryPage = z.object({
  repositories: z.array(z.object({
    id: z.number().int(), name: z.string(), full_name: z.string(), private: z.boolean(), default_branch: z.string(), html_url: z.string(),
    pushed_at: z.string().nullish(),
    owner: z.object({ login: z.string(), type: z.string().optional(), avatar_url: z.string().optional() }),
  })),
});

const isoOrNull = (t: string | null | undefined): string | null => {
  const ms = t ? Date.parse(t) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

/**
 * Every repository the connection's installations can see (see the shortcut above for the limit), newest push first; one that was never pushed to last.
 * `installation` limits it to one installation (GitHub's id); one this connection does not have is an empty list.
 */
export async function listRepositories(deps: Deps, organisationId: string, only: { installation?: number } = {}): Promise<GithubRepository[]> {
  const gh = await githubClient(deps, organisationId);
  const installs = (await deps.db.select().from(gitInstallation).where(and(eq(gitInstallation.connectionId, gh.connectionId), isNull(gitInstallation.removedAt))).orderBy(asc(gitInstallation.createdAt), asc(gitInstallation.id)))
    .filter((i) => only.installation === undefined || i.installationId === only.installation);
  const { web } = githubUrls(deps.config);
  const out: GithubRepository[] = [];
  for (const inst of installs) {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = repositoryPage.safeParse(await gh.installation(inst.installationId, "GET", "/installation/repositories", { query: { per_page: PAGE_SIZE, page } }));
      if (!body.success) throw new ApiException(apiError("github_error", undefined, { message: "GitHub's list of repositories was not what was expected." }));
      for (const r of body.data.repositories) {
        out.push({
          id: r.id, fullName: r.full_name, name: r.name, private: r.private, defaultBranch: r.default_branch, htmlUrl: r.html_url, installationId: inst.installationId,
          owner: { login: r.owner.login, type: r.owner.type ?? "User", avatarUrl: r.owner.avatar_url ?? `${web}/${encodeURIComponent(r.owner.login)}.png` },
          pushedAt: isoOrNull(r.pushed_at),
        });
      }
      if (body.data.repositories.length < PAGE_SIZE) break;
    }
  }
  return out.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? "") || a.fullName.localeCompare(b.fullName));
}

export const disconnectNote = "The connection is removed from this server. The app still exists on GitHub: delete it there too, at the address above.";

/** The rows go; the app on GitHub does not (this server cannot delete it without the owner's own GitHub login). */
export async function disconnect(deps: Deps, principal: Principal, info: RequestInfo = {}) {
  const status = await connectionStatus(deps, principal.organisationId);
  if (!status.connection) {
    throw new ApiException(apiError("not_found", { reason: "github_not_connected" }, { message: "GitHub is not connected to this server.", hint: "There is nothing to remove." }));
  }
  const { id, slug } = status.connection;
  await deps.db.transaction(async (tx) => {
    await tx.delete(gitConnection).where(and(eq(gitConnection.id, id), eq(gitConnection.organisationId, principal.organisationId)));
    await recordAudit(tx, {
      by: principal, action: "github.disconnect", target: { type: "git_connection", id }, organisationId: principal.organisationId,
      detail: { app: slug, installations: status.installations.length }, ip: info.ip,
    });
  });
  forgetInstallationTokens(deps, id);
  return { id, deleted: true as const, settingsUrl: status.connection.settingsUrl, note: disconnectNote };
}
