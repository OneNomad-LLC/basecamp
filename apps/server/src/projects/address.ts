import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { DbOrTx } from "../db/client.ts";
import { app, appHealth, deployment, environment, project, server } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { httpsReady } from "../proxy/certs.ts";
import { AddressNotFoundError, ServerAddressError, hostnameColumns, hostnameOf, routeHostname } from "../proxy/address.ts";

type UrlConfig = Pick<Deps["config"], "appsDomain" | "ipTls">;

/**
 * The address a client fetches for an app environment, with no port or trailing slash: https on a server with a domain
 * (its certificates are automatic), plain http on one installed by IP address. The mode decides, not the public URL.
 * A server installed by IP address with HTTPS gets certificates too, but one can be late or refused (sslip.io shares a rate
 * limit), so a name is https only while Caddy holds its certificate (see proxy/certs.ts) and http, which also answers, before.
 */
export const urlFor = (config: UrlConfig, hostname: string): string => `${config.appsDomain || (config.ipTls && httpsReady(hostname)) ? "https" : "http"}://${hostname}`;

/**
 * The app environment's address, or null when none can be made (the server's address is a domain name, which the deploy
 * job would already have failed on, or the rows are gone). Any other failure, a database error above all, is thrown.
 */
export async function environmentUrl(db: DbOrTx, config: UrlConfig, d: { appId: string; environmentId: string }): Promise<string | null> {
  try {
    return urlFor(config, await routeHostname(db, d));
  } catch (e) {
    if (e instanceof ServerAddressError || e instanceof AddressNotFoundError) return null;
    throw e;
  }
}

/** The address of a deployment's response: set only while it is live. */
export const deploymentUrl = (db: DbOrTx, config: UrlConfig, d: { appId: string; environmentId: string; status: string }): Promise<string | null> =>
  d.status === "live" ? environmentUrl(db, config, d) : Promise.resolve(null);

/** The current live address of each app that has one, by app id. One query, whatever the number of apps. */
export async function appUrls(db: DbOrTx, config: UrlConfig, appIds: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (appIds.length === 0) return found;
  const live = await db.select({ appId: deployment.appId, ...hostnameColumns }).from(deployment)
    .innerJoin(app, eq(app.id, deployment.appId))
    .innerJoin(project, eq(project.id, app.projectId))
    .innerJoin(server, eq(server.id, app.serverId))
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(inArray(deployment.appId, appIds), eq(deployment.status, "live"), eq(environment.kind, "production"))).orderBy(desc(deployment.createdAt));
  for (const d of live) {
    if (found.has(d.appId)) continue; // the newest live deployment wins
    try {
      found.set(d.appId, urlFor(config, hostnameOf(d)));
    } catch (e) {
      if (!(e instanceof ServerAddressError)) throw e; // a server whose address is a name has no automatic address
    }
  }
  return found;
}

/** Since when each app's live production version has failed its health check (notify/monitor.ts), by app id. An app that answers, or has nothing live, is not in the map. */
export async function appsDownSince(db: DbOrTx, appIds: string[]): Promise<Map<string, string>> {
  if (appIds.length === 0) return new Map();
  const down = await db.selectDistinct({ appId: appHealth.appId, downSince: appHealth.downSince }).from(appHealth)
    .innerJoin(deployment, eq(deployment.appId, appHealth.appId))
    .innerJoin(environment, eq(environment.id, deployment.environmentId))
    .where(and(inArray(appHealth.appId, appIds), isNotNull(appHealth.downSince), eq(deployment.status, "live"), eq(environment.kind, "production")));
  return new Map(down.map((r) => [r.appId, r.downSince!.toISOString()]));
}
