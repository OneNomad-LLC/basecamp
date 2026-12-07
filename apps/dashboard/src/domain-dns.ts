import type { Domain } from "@onenomad/schema/entities/domain";

/**
 * What a domain's card offers for its DNS record. `apply`: Basecamp manages the zone and the domain does not point at the server, so Apply Changes can make (or fix) the record.
 * `waiting`: Basecamp made the record and DNS has not caught up yet. null: nothing to do here (the zone is not managed, or the domain is verified and right).
 */
export function domainDnsAction(d: Pick<Domain, "status" | "misconfiguredSince" | "dns">): "apply" | "waiting" | null {
  if (!d.dns) return null;
  if (d.status === "verified") return d.misconfiguredSince !== null ? "apply" : null;
  return d.dns.records > 0 ? "waiting" : "apply";
}
