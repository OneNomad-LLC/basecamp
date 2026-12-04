import { eq } from "drizzle-orm";
import { brand } from "@onenomad/schema/brand";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { decrypt } from "../crypto.ts";
import { gitConnection } from "../db/schema.ts";
import type { Config, Deps } from "../http/deps.ts";
import { signAppJwt } from "./jwt.ts";

// What the rest of the server uses to talk to GitHub as this install's own app (tasks 2.8 and 2.10 build on it):
//
//   const gh = await githubClient(deps, organisationId);            // not_found (github_not_connected) when GitHub is not connected
//   await gh.app("GET", "/app/installations");                      // as the app: a fresh JWT per call
//   await gh.installation(id, "GET", "/installation/repositories"); // as an installation: a token, kept in memory until a minute before it expires
//   const { token } = await gh.installationToken(id);               // the token itself, for a call the client cannot make (a tarball download)
//   gh.webhookSecret();                                             // for verifying a webhook delivery's signature
//
// The private key and the secrets are decrypted per client and never leave it except through webhookSecret() and an installation token.
// A failed call throws GithubError (an ApiException: `github_error`, 502) whose message holds GitHub's status and message, nothing else.

export const githubUrls = (config: Pick<Config, "githubWebUrl" | "githubApiUrl">) => ({
  web: config.githubWebUrl ?? "https://github.com",
  api: config.githubApiUrl ?? "https://api.github.com",
});

/** A GitHub call that did not succeed. `githubStatus` is GitHub's status, or 0 when GitHub could not be reached. */
export class GithubError extends ApiException {
  readonly githubStatus: number;
  constructor(githubStatus: number, message: string) {
    super(apiError("github_error", undefined, { message }));
    this.githubStatus = githubStatus;
  }
}

export interface GithubRequestOptions {
  query?: Record<string, string | number>;
  body?: unknown;
}

type ClientDeps = Pick<Deps, "db" | "key" | "config" | "clock" | "log">;

const TIMEOUT_MS = 20_000;
const REFRESH_BEFORE_EXPIRY_MS = 60_000;

/** One call to GitHub's API. `bearer` is a JWT or an installation token, or null for the one call that has neither (the manifest code exchange). */
export async function githubFetch<T>(deps: Pick<Deps, "config" | "log">, bearer: string | null, method: string, path: string, opts: GithubRequestOptions = {}): Promise<T> {
  const url = new URL(path, `${githubUrls(deps.config).api}/`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
  const failed = (status: number, message: string): never => {
    // Status and GitHub's message only: never the request, its headers or a body.
    deps.log?.warn({ status, message, method, path: url.pathname }, "GitHub request failed");
    throw new GithubError(status, status === 0 ? message : `GitHub answered ${status}: ${message}`);
  };
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": brand.productName.replaceAll(" ", "-"),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return failed(0, "GitHub could not be reached.");
  }
  const text = await res.text();
  let json: unknown;
  try { json = text ? JSON.parse(text) : undefined; } catch { /* not JSON: said below if it matters */ }
  if (!res.ok) {
    const message = (json as { message?: unknown } | undefined)?.message;
    return failed(res.status, (typeof message === "string" ? message : res.statusText || "no message").slice(0, 200));
  }
  if (json === undefined) return failed(res.status, "GitHub's answer was empty or not JSON.");
  return json as T;
}

export interface InstallationToken { token: string; expiresAt: Date }

export interface GithubClient {
  readonly connectionId: string;
  /** GitHub's id of the app. */
  readonly appId: string;
  readonly slug: string;
  /** The API's base address, for a call made outside the client (with `installationToken`). */
  readonly apiUrl: string;
  /** The secret GitHub signs this app's webhook deliveries with. */
  webhookSecret(): string;
  /** A call as the app itself (a JWT valid for a few minutes, made for this call). */
  app<T = unknown>(method: string, path: string, opts?: GithubRequestOptions): Promise<T>;
  /** An installation's token: cached in memory per server until a minute before it expires. */
  installationToken(installationId: number): Promise<InstallationToken>;
  /** A call as an installation. A 401 (token revoked early) fetches a fresh token and tries once more. */
  installation<T = unknown>(installationId: number, method: string, path: string, opts?: GithubRequestOptions): Promise<T>;
}

// Per server (keyed by its database handle), so servers built side by side in a test do not share tokens.
const caches = new WeakMap<object, Map<string, InstallationToken>>();
const cacheOf = (deps: ClientDeps) => {
  let c = caches.get(deps.db);
  if (!c) caches.set(deps.db, (c = new Map()));
  return c;
};

/** Drops the tokens kept for a connection (it was removed). */
export function forgetInstallationTokens(deps: Pick<Deps, "db">, connectionId: string): void {
  const c = caches.get(deps.db);
  for (const k of [...(c?.keys() ?? [])]) if (k.startsWith(`${connectionId}:`)) c!.delete(k);
}

export async function githubClient(deps: ClientDeps, organisationId: string): Promise<GithubClient> {
  const [row] = await deps.db.select().from(gitConnection).where(eq(gitConnection.organisationId, organisationId));
  if (!row) {
    throw new ApiException(apiError("not_found", { reason: "github_not_connected" }, {
      message: "GitHub is not connected to this server.",
      hint: "Connect GitHub first (the owner does this from the dashboard), then try again.",
    }));
  }
  const privateKey = decrypt(row.privateKey, deps.key);
  const webhookSecret = decrypt(row.webhookSecret, deps.key);
  const cache = cacheOf(deps);
  const app: GithubClient["app"] = (method, path, opts) => githubFetch(deps, signAppJwt(row.githubAppId, privateKey), method, path, opts);

  const installationToken: GithubClient["installationToken"] = async (installationId) => {
    const key = `${row.id}:${installationId}`;
    const kept = cache.get(key);
    if (kept && kept.expiresAt.getTime() - REFRESH_BEFORE_EXPIRY_MS > deps.clock().getTime()) return kept;
    const made = await app<{ token: string; expires_at: string }>("POST", `/app/installations/${installationId}/access_tokens`);
    const fresh = { token: made.token, expiresAt: new Date(made.expires_at) };
    cache.set(key, fresh);
    return fresh;
  };

  return {
    connectionId: row.id,
    appId: row.githubAppId,
    slug: row.slug,
    apiUrl: githubUrls(deps.config).api,
    webhookSecret: () => webhookSecret,
    app,
    installationToken,
    async installation(installationId, method, path, opts) {
      try {
        return await githubFetch(deps, (await installationToken(installationId)).token, method, path, opts);
      } catch (e) {
        if (!(e instanceof GithubError) || e.githubStatus !== 401) throw e;
        cache.delete(`${row.id}:${installationId}`);
        return githubFetch(deps, (await installationToken(installationId)).token, method, path, opts);
      }
    },
  };
}
