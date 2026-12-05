import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

// DNS connections (task 12.1, phase 12): the account's link to a DNS provider, so Basecamp can read and change a zone through the provider's API. Optional and
// the owner's: an install with no connection has no DNS page and no background work. Basecamp never answers DNS itself. A connection's token is stored
// encrypted and never shown again (the API only says which provider it is and which zones it reaches).

export const dnsProviders = ["digitalocean", "porkbun", "cloudflare"] as const;
export const dnsProviderNames = { digitalocean: "DigitalOcean", porkbun: "Porkbun", cloudflare: "Cloudflare" } as const;
/** The record types Basecamp edits; any other type a zone holds is shown and left alone. */
export const dnsRecordTypes = ["A", "AAAA", "CNAME", "MX", "TXT", "CAA", "SRV", "NS"] as const;
/** The lowest TTL, in seconds, each provider accepts: Porkbun refuses less than 10 minutes. */
export const dnsMinTtl = { digitalocean: 30, porkbun: 600, cloudflare: 60 } as const;
export const dnsLimits = { maxConnections: 10 } as const;

const secret = (what: string) => z.string().trim().min(8).max(500).describe(`${what} Write-only: it is stored encrypted and never shown again.`);

export const dnsCredentialsInputSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("digitalocean"), token: secret("A DigitalOcean personal access token with read and write scope on domains.") }),
  z.object({ provider: z.literal("cloudflare"), token: secret("A Cloudflare API token with Zone: Read and DNS: Edit on the zones to manage.") }),
  z.object({
    provider: z.literal("porkbun"),
    apiKey: z.string().trim().min(8).max(200).describe("The Porkbun API key (`pk1_...`). Write-only."),
    secretKey: z.string().trim().min(8).max(200).describe("The Porkbun secret API key (`sk1_...`). Write-only."),
  }),
]).meta({ id: "DnsCredentialsInput" });
export type DnsCredentialsInput = z.input<typeof dnsCredentialsInputSchema>;

const connectionName = z.string().trim().min(1).max(60);
export const createDnsConnectionInputSchema = z.object({
  name: connectionName.describe("A name for the connection, unique in the account."),
  credentials: dnsCredentialsInputSchema,
}).meta({ id: "CreateDnsConnectionInput" });

export const updateDnsConnectionInputSchema = z.object({
  name: connectionName.optional(),
  credentials: dnsCredentialsInputSchema.optional().describe("Replaces the token. It must be for the same provider."),
}).meta({ id: "UpdateDnsConnectionInput" });

export const dnsConnectionZoneSchema = z.object({
  name: z.string().describe("The zone's name, for example `example.com`."),
  writable: z.boolean().describe("False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain)."),
  note: z.string().nullable().describe("Why it is not writable, and what to do; null otherwise."),
}).meta({ id: "DnsConnectionZone" });

export const dnsConnectionSchema = z.object({
  id: idSchema(idPrefixes.dnsConnection),
  name: z.string(),
  provider: openEnum(dnsProviders),
  zones: z.array(dnsConnectionZoneSchema).describe("The zones the token reached when the connection was made, tested or its token replaced."),
  zonesCheckedAt: timestamp.nullable(),
  lastError: z.string().nullable().describe("Why the last check failed (the provider's reason, never the token); null after a success."),
  createdAt: timestamp,
  updatedAt: timestamp,
}).meta({ id: "DnsConnection" });
export type DnsConnection = z.infer<typeof dnsConnectionSchema>;

export const dnsConnectionListSchema = z.object({ items: z.array(dnsConnectionSchema) }).meta({ id: "DnsConnectionList" });

export const dnsConnectionTestSchema = z.object({
  ok: z.boolean(),
  error: z.string().nullable().describe("Why the token was refused or the zones could not be listed, in the provider's words (never the token); null when it worked."),
  zones: z.array(dnsConnectionZoneSchema),
}).meta({ id: "DnsConnectionTest" });

export const dnsZoneSchema = z.object({
  name: z.string(),
  provider: openEnum(dnsProviders),
  connection: z.object({ id: idSchema(idPrefixes.dnsConnection), name: z.string() }),
  writable: z.boolean(),
  note: z.string().nullable(),
}).meta({ id: "DnsZone" });
export type DnsZone = z.infer<typeof dnsZoneSchema>;

export const dnsZoneListSchema = z.object({
  items: z.array(dnsZoneSchema).describe("Every zone of every connection, by name."),
  problems: z.array(z.object({ connection: z.string(), error: z.string() })).describe("Connections whose provider could not be asked (a revoked token, the provider down): their zones are missing from `items`."),
}).meta({ id: "DnsZoneList" });
