import { z } from "zod";
import { copyDnsZoneInputSchema, createDnsConnectionInputSchema, createDnsRecordInputSchema, createDnsZoneInputSchema, dnsConnectionListSchema, dnsConnectionSchema, dnsConnectionTestSchema, dnsImportResultSchema, dnsNameserversChangeSchema, dnsNameserversSchema, dnsRecordDeletedSchema, dnsRecordListSchema, dnsRecordWrittenSchema, dnsZoneCopyResultSchema, dnsZoneExportSchema, dnsZoneListSchema, dnsZoneSchema, importDnsZoneInputSchema, setDnsNameserversInputSchema, updateDnsConnectionInputSchema, updateDnsRecordInputSchema } from "../entities/dns.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, queryBoolean } from "./define.ts";

export const dnsConnectionParams = z.object({ connection: z.string().min(1).max(100).describe("The connection's id (`dns_...`) or name.") });

// DNS connections belong to the account and are the owner's alone: a provider token can change every zone it reaches. A token needs the `domains` scope.
const who = "Needs the owner and, for a token, the `domains` scope.";

export const connectionsList = defineRoute({
  operationId: "dnsConnectionsList", method: "GET", path: "/v1/dns/connections", access: access.scope("domains"), response: dnsConnectionListSchema,
  summary: `List the account's DNS connections: each one's provider and the zones it reached when it was last checked. Tokens are never shown. ${who}`,
});
export const connectionsCreate = defineRoute({
  operationId: "dnsConnectionsCreate", method: "POST", path: "/v1/dns/connections", access: access.scope("domains"), body: createDnsConnectionInputSchema, successStatus: 201, response: dnsConnectionSchema, errors: ["conflict"],
  summary: `Connect a DigitalOcean, Porkbun or Cloudflare account so its zones can be managed from here. The token is checked against the provider first (a refused token is answered with the provider's reason) and stored encrypted, never shown again. A zone that another connection already reaches is refused. Basecamp only calls the provider's API; it never answers DNS. ${who}`,
});
export const connectionsUpdate = defineRoute({
  operationId: "dnsConnectionsUpdate", method: "PATCH", path: "/v1/dns/connections/{connection}", access: access.scope("domains"), params: dnsConnectionParams, body: updateDnsConnectionInputSchema, response: dnsConnectionSchema, errors: ["conflict"],
  summary: `Rename a connection, or replace its token (the new one is checked first, and must be for the same provider). ${who}`,
});
export const connectionsDelete = defineRoute({
  operationId: "dnsConnectionsDelete", method: "DELETE", path: "/v1/dns/connections/{connection}", access: access.scope("domains"), params: dnsConnectionParams, response: deleted(idPrefixes.dnsConnection, "DeletedDnsConnection"),
  summary: `Disconnect: forget the token. Every record stays at the provider; Basecamp changes nothing there. ${who}`,
});
export const connectionsTest = defineRoute({
  operationId: "dnsConnectionsTest", method: "POST", path: "/v1/dns/connections/{connection}/test", access: access.scope("domains"), params: dnsConnectionParams, response: dnsConnectionTestSchema,
  summary: `Check the token against the provider now and list its zones. A refusal is answered with ok false and the provider's reason. ${who}`,
});
export const zonesList = defineRoute({
  operationId: "dnsZonesList", method: "GET", path: "/v1/dns/zones", access: access.scope("domains"), response: dnsZoneListSchema,
  query: z.object({ refresh: queryBoolean("Ask every provider now and keep what it says (default false: the zones each connection reached when it was last checked).").optional() }),
  summary: `List the zones of every connection, as each reached them when it was last checked (connect, test, replace the token, or \`refresh\`). With \`refresh=true\` each provider is asked now. A connection whose last check failed, or that cannot be asked, is named in \`problems\` and its zones are not listed. ${who}`,
});

export const dnsZoneParams = z.object({ zone: z.string().min(1).max(255).describe("The zone's name, for example `example.com`, from the zone list.") });
export const dnsRecordParams = dnsZoneParams.extend({ record: z.string().min(1).max(200).describe("The record's id, from the record list.") });
const changes = "Checked here first (an IP for A and AAAA, a hostname for CNAME, MX, NS and ALIAS, no CNAME beside another record of its name, no A, AAAA, CNAME or second ALIAS beside an ALIAS, ALIAS at Porkbun only, the provider's lowest TTL), then applied at the provider at once.";

export const recordsList = defineRoute({
  operationId: "dnsRecordsList", method: "GET", path: "/v1/dns/zones/{zone}/records", access: access.scope("domains"), params: dnsZoneParams, response: dnsRecordListSchema,
  summary: `List a zone's records, read from the provider now: name, type, value, TTL, priority and the app domain that uses the name. The apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and ALIAS (Porkbun's) are shown and cannot be changed. ${who}`,
});
const unseen = "When other nameservers answer for the zone, `notSeen` says the change is not seen yet and offers switching the nameservers to this provider.";
export const recordsAdd = defineRoute({
  operationId: "dnsRecordsAdd", method: "POST", path: "/v1/dns/zones/{zone}/records", access: access.scope("domains"), params: dnsZoneParams, body: createDnsRecordInputSchema, successStatus: 201, response: dnsRecordWrittenSchema, errors: ["conflict"],
  summary: `Add a record to a zone. ${changes} ${unseen} ${who}`,
});
export const recordsUpdate = defineRoute({
  operationId: "dnsRecordsUpdate", method: "PATCH", path: "/v1/dns/zones/{zone}/records/{record}", access: access.scope("domains"), params: dnsRecordParams, body: updateDnsRecordInputSchema, response: dnsRecordWrittenSchema, errors: ["conflict"],
  summary: `Change a record; fields left out keep their value. ${changes} ${unseen} ${who}`,
});
export const recordsRemove = defineRoute({
  operationId: "dnsRecordsRemove", method: "DELETE", path: "/v1/dns/zones/{zone}/records/{record}", access: access.scope("domains"), params: dnsRecordParams, response: dnsRecordDeletedSchema, errors: ["conflict"],
  summary: `Delete a record at the provider. The plan names the app domain that uses the name, if one does. ${who}`,
});
export const zoneImport = defineRoute({
  operationId: "dnsZoneImport", method: "POST", path: "/v1/dns/zones/{zone}/import", access: access.scope("domains"), params: dnsZoneParams, body: importDnsZoneInputSchema, response: dnsImportResultSchema, errors: ["conflict"],
  summary: `Import a BIND zone file into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA, CNAME or ALIAS value for another at the same name) or left alone when the zone already has it; the apex SOA and NS and unsupported types are skipped and listed. An ALIAS is imported into a Porkbun zone; elsewhere, or when it clashes with the zone, it is skipped with the reason and never refuses the import. Every record is checked first as a record added by hand is, against the zone as it will be after the import, and a bad line is refused with its line number before anything is sent. TTLs below the provider's lowest are raised to it. With \`dryRun\` the plan is returned and nothing changes. Applied record by record: a provider failure on one is reported and the rest go on. ${unseen} ${who}`,
});
export const zoneExport = defineRoute({
  operationId: "dnsZoneExport", method: "GET", path: "/v1/dns/zones/{zone}/export", access: access.scope("domains"), params: dnsZoneParams, response: dnsZoneExportSchema,
  summary: `Export a zone as a BIND zone file, read from the provider now: every record it lists, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. Importing the file into another zone (\`dnsZoneImport\`) brings back its editable records. ${who}`,
});

// Moving a domain's DNS: a zone made at a provider, copied from one connection to another, and the domain's nameservers read and set at its registrar.
export const zonesCreate = defineRoute({
  operationId: "dnsZonesCreate", method: "POST", path: "/v1/dns/connections/{connection}/zones", access: access.scope("domains"), params: dnsConnectionParams, body: createDnsZoneInputSchema, successStatus: 201, response: dnsZoneSchema, errors: ["conflict"],
  summary: `Make an empty zone at a connection's provider, ready for its records before the domain's nameservers point there. DigitalOcean only: a Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here yet. With \`dryRun\` nothing is made. ${who}`,
});
export const zoneCopy = defineRoute({
  operationId: "dnsZoneCopy", method: "POST", path: "/v1/dns/zones/{zone}/copy", access: access.scope("domains"), params: dnsZoneParams, body: copyDnsZoneInputSchema, response: dnsZoneCopyResultSchema, errors: ["conflict"],
  summary: `Copy a zone's records from one connection to another, making the zone at \`to\` first when its provider has none (DigitalOcean only; \`created\` says so). Records are planned and applied as a zone-file import is: added, changed or left alone, never deleted. The apex NS and SOA are skipped, and so is any record the target cannot hold, with the reason. An ALIAS is copied as it is into a Porkbun zone; for another target it (or Cloudflare's CNAME at the apex) is resolved now to the A and AAAA records it answers with and listed in \`converted\`: those do not follow later changes to the target's addresses. With \`dryRun\` the plan is returned and nothing changes. ${who}`,
});
export const nameserversGet = defineRoute({
  operationId: "dnsNameserversGet", method: "GET", path: "/v1/dns/zones/{zone}/nameservers", access: access.scope("domains"), params: dnsZoneParams, response: dnsNameserversSchema,
  summary: `Where a domain's DNS is answered from: the nameservers set at its registrar (a connected Porkbun that lists the domain) and whether DNSSEC is on there, the nameservers answering publicly now, and each connection's nameservers for the zone and whether it holds the zone. Asks the registrar and the providers now. ${who}`,
});
export const nameserversSet = defineRoute({
  operationId: "dnsNameserversSet", method: "PATCH", path: "/v1/dns/zones/{zone}/nameservers", access: access.scope("domains"), params: dnsZoneParams, body: setDnsNameserversInputSchema, response: dnsNameserversChangeSchema, errors: ["conflict"],
  summary: `Set a domain's nameservers at its registrar: \`to\` a connection, whose provider's nameservers are set, or \`nameservers\` to set by name. Refused when \`to\` does not hold the zone (copy it first), when DNSSEC records are set at the registry (turn DNSSEC off first, or the domain stops resolving), and when no connected registrar lists the domain. The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours (up to two days). ${who}`,
});
