import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { defaultRedirectStatus, type Domain, type DomainDns, type DnsRecord } from "@onenomad/schema/entities/domain";
import { isIPv4 } from "node:net";
import type { DbOrTx } from "../db/client.ts";
import { domain, environment, server } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { bareHost, routeHostname } from "../proxy/address.ts";
import { urlFor } from "../projects/address.ts";
import type { AppRow } from "../projects/lookup.ts";

type Row = typeof domain.$inferSelect;

/** What a domain's DNS record points at: the server's public IPv4, and the app's automatic address (domain mode only, null otherwise). */
export interface DnsTargets {
  serverIp: string;
  automaticAddress: string | null;
}

/**
 * The record targets for an app. An A record needs an IPv4 address, so a server whose address is an IPv6 address or a name cannot
 * take a custom domain until it is given one (the installer records it).
 */
export async function dnsTargets(db: DbOrTx, config: Pick<Deps["config"], "appsDomain">, theApp: AppRow): Promise<DnsTargets> {
  const [srv] = await db.select().from(server).where(eq(server.id, theApp.serverId));
  const serverIp = srv ? bareHost(srv.address) : "";
  if (!isIPv4(serverIp)) {
    throw new ApiException(apiError("validation_failed", { reason: "server_address", serverIp }, {
      message: `The server's address "${serverIp}" is not an IPv4 address, so there is no A record to show for a domain.`,
      hint: "Set the server's public IPv4 address (the installer's CAMP_SERVER_IP), then try again.",
    }));
  }
  let automaticAddress: string | null = null;
  if (config.appsDomain) {
    const [prod] = await db.select({ id: environment.id }).from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "production")));
    if (prod) automaticAddress = await routeHostname(db, { appId: theApp.id, environmentId: prod.id }).catch(() => null);
  }
  return { serverIp, automaticAddress };
}

// shortcut: a "subdomain" is a name with three or more labels, since a CNAME is not allowed at a zone's apex and there is no public-suffix list here.
// A name like shop.co.uk is then treated as an apex and shows the A record only, which always works. Upgrade if that matters.
const isSubdomain = (hostname: string): boolean => hostname.split(".").length > 2;

/** Where a domain sends its visitors, or null when it serves the app. */
export const redirectOf = (row: Pick<Row, "redirectTo" | "redirectStatus">): Domain["redirect"] =>
  row.redirectTo ? { to: row.redirectTo, status: (row.redirectStatus ?? defaultRedirectStatus) as NonNullable<Domain["redirect"]>["status"] } : null;

/** The last DNS check of a domain, or null before the first. */
export const checkOf = (row: Pick<Row, "lastCheckedAt" | "lastCheckPassed" | "lastCheckFound" | "lastCheckMessage">): Domain["check"] =>
  row.lastCheckedAt ? { at: row.lastCheckedAt.toISOString(), passed: row.lastCheckPassed ?? false, found: row.lastCheckFound, message: row.lastCheckMessage ?? "" } : null;

export function toDomain(row: Row, targets: DnsTargets, config: Pick<Deps["config"], "appsDomain" | "ipTls">, dns: DomainDns | null): Domain {
  const record: DnsRecord = { type: "A", name: row.hostname, value: targets.serverIp };
  const alternative: DnsRecord | null = targets.automaticAddress && isSubdomain(row.hostname) ? { type: "CNAME", name: row.hostname, value: targets.automaticAddress } : null;
  return {
    id: row.id as Domain["id"], appId: row.appId as Domain["appId"], hostname: row.hostname, status: row.status, record, alternative, branch: row.branch,
    redirect: redirectOf(row), check: checkOf(row), misconfiguredSince: row.misconfiguredSince?.toISOString() ?? null, dns, url: urlFor(config, row.hostname), verifiedAt: row.verifiedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString(),
  };
}
