import { z } from "zod";
import { createDnsConnectionInputSchema, dnsConnectionListSchema, dnsConnectionSchema, dnsConnectionTestSchema, dnsZoneListSchema, updateDnsConnectionInputSchema } from "../entities/dns.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";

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
  summary: `List the zones of every connection, asking each provider now. A connection whose provider cannot be asked is named in \`problems\`. ${who}`,
});
