import { z } from "zod";
import { createDnsConnectionInputSchema, createDnsRecordInputSchema, dnsConnectionListSchema, dnsConnectionSchema, dnsConnectionTestSchema, dnsImportResultSchema, dnsRecordDeletedSchema, dnsRecordListSchema, dnsRecordSchema, dnsZoneListSchema, importDnsZoneInputSchema, updateDnsConnectionInputSchema, updateDnsRecordInputSchema } from "../entities/dns.ts";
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
const changes = "Checked here first (an IP for A and AAAA, a hostname for CNAME, MX and NS, no CNAME beside another record of its name, the provider's lowest TTL), then applied at the provider at once.";

export const recordsList = defineRoute({
  operationId: "dnsRecordsList", method: "GET", path: "/v1/dns/zones/{zone}/records", access: access.scope("domains"), params: dnsZoneParams, response: dnsRecordListSchema,
  summary: `List a zone's records, read from the provider now: name, type, value, TTL, priority and the app domain that uses the name. The apex NS, SOA and types other than A, AAAA, CNAME, MX, TXT, CAA, SRV and NS are shown and cannot be changed. ${who}`,
});
export const recordsAdd = defineRoute({
  operationId: "dnsRecordsAdd", method: "POST", path: "/v1/dns/zones/{zone}/records", access: access.scope("domains"), params: dnsZoneParams, body: createDnsRecordInputSchema, successStatus: 201, response: dnsRecordSchema, errors: ["conflict"],
  summary: `Add a record to a zone. ${changes} ${who}`,
});
export const recordsUpdate = defineRoute({
  operationId: "dnsRecordsUpdate", method: "PATCH", path: "/v1/dns/zones/{zone}/records/{record}", access: access.scope("domains"), params: dnsRecordParams, body: updateDnsRecordInputSchema, response: dnsRecordSchema, errors: ["conflict"],
  summary: `Change a record; fields left out keep their value. ${changes} ${who}`,
});
export const recordsRemove = defineRoute({
  operationId: "dnsRecordsRemove", method: "DELETE", path: "/v1/dns/zones/{zone}/records/{record}", access: access.scope("domains"), params: dnsRecordParams, response: dnsRecordDeletedSchema, errors: ["conflict"],
  summary: `Delete a record at the provider. The plan names the app domain that uses the name, if one does. ${who}`,
});
export const zoneImport = defineRoute({
  operationId: "dnsZoneImport", method: "POST", path: "/v1/dns/zones/{zone}/import", access: access.scope("domains"), params: dnsZoneParams, body: importDnsZoneInputSchema, response: dnsImportResultSchema, errors: ["conflict"],
  summary: `Import a BIND zone file into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA or CNAME value for another at the same name) or left alone when the zone already has it; the apex SOA and NS and unsupported types are skipped and listed. Every record is checked first as a record added by hand is, against the zone as it will be after the import, and a bad line is refused with its line number before anything is sent. TTLs below the provider's lowest are raised to it. With \`dryRun\` the plan is returned and nothing changes. Applied record by record: a provider failure on one is reported and the rest go on. ${who}`,
});
