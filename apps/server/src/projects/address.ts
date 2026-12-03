import { and, desc, eq, inArray } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { deployment } from "../db/schema.ts";
import { routeHostname } from "../deploy/deploy.job.ts";
import type { Deps } from "../http/deps.ts";

type UrlConfig = Pick<Deps["config"], "publicBaseUrl">;

/**
 * The address a client fetches for an app environment: the scheme the server itself is served on (so plain http
 * until the install has a domain) and the hostname the proxy routes, with no port or trailing slash. Null when the
 * hostname cannot be made, which the deploy job would already have failed on.
 */
export const urlFor = (config: UrlConfig, hostname: string): string => `${new URL(config.publicBaseUrl).protocol}//${hostname}`;

export async function environmentUrl(db: DbOrTx, config: UrlConfig, d: { appId: string; environmentId: string }): Promise<string | null> {
  try {
    return urlFor(config, await routeHostname(db, d));
  } catch {
    return null;
  }
}

/** The address of a deployment's response: set only while it is live. */
export const deploymentUrl = (db: DbOrTx, config: UrlConfig, d: { appId: string; environmentId: string; status: string }): Promise<string | null> =>
  d.status === "live" ? environmentUrl(db, config, d) : Promise.resolve(null);

/** The current live address of each app that has one, by app id. One query for the live deployments, one per live app for its host. */
export async function appUrls(db: DbOrTx, config: UrlConfig, appIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (appIds.length === 0) return found;
  const live = await db.select({ appId: deployment.appId, environmentId: deployment.environmentId }).from(deployment)
    .where(and(inArray(deployment.appId, appIds), eq(deployment.status, "live"))).orderBy(desc(deployment.createdAt));
  const seen = new Set<string>();
  for (const d of live) {
    if (seen.has(d.appId)) continue;
    seen.add(d.appId);
    const url = await environmentUrl(db, config, d);
    if (url) found.set(d.appId, url);
  }
  return found;
}
