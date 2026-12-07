import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

// DNS connections (task 12.1, phase 12): the account's link to a DNS provider, so Basecamp can read and change a zone through the provider's API. Optional and
// the owner's: an install with no connection has no DNS page and no background work. Basecamp never answers DNS itself. A connection's token is stored
// encrypted and never shown again (the API only says which provider it is and which zones it reaches).

export const dnsProviders = ["digitalocean", "porkbun", "cloudflare"] as const;
export type DnsProvider = (typeof dnsProviders)[number];
export const dnsProviderNames: Record<DnsProvider, string> = { digitalocean: "DigitalOcean", porkbun: "Porkbun", cloudflare: "Cloudflare" };
/** A provider's display name; one a newer server knows and this build does not shows as its id. */
export const dnsProviderLabel = (provider: string): string => dnsProviderNames[provider as DnsProvider] ?? provider;
/** The record types Basecamp edits; any other type a zone holds is shown and left alone. ALIAS is Porkbun's alone: the other providers refuse it. */
export const dnsRecordTypes = ["A", "AAAA", "CNAME", "MX", "TXT", "CAA", "SRV", "NS", "ALIAS"] as const;
export type DnsRecordType = (typeof dnsRecordTypes)[number];
/** The lowest TTL, in seconds, each provider accepts: Porkbun refuses less than 10 minutes. */
export const dnsMinTtl: Record<DnsProvider, number> = { digitalocean: 30, porkbun: 600, cloudflare: 60 };
export const dnsLimits = { maxConnections: 10, /** Records one zone-file import may hold; a bigger zone is imported in parts. */ maxImportRecords: 1000 } as const;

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

const servedElsewhere = z.string().nullable().default(null).describe("The nameservers that answer for the zone when they are not this provider's (a domain registered at Porkbun whose DNS is at Cloudflare, or a zone added before its nameservers moved): a change made here is not seen, and the zone does not count against another connection that does answer for it. Null when the provider answers, or when it could not be told.");

export const dnsConnectionZoneSchema = z.object({
  name: z.string().describe("The zone's name, for example `example.com`."),
  writable: z.boolean().describe("False when Basecamp can see the zone but the provider will not let this token change it (Porkbun: API access is off for the domain)."),
  note: z.string().nullable().describe("Why it is not writable and what to do, or that another provider answers for it; null otherwise."),
  servedElsewhere: servedElsewhere,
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
  servedElsewhere: servedElsewhere,
}).meta({ id: "DnsZone" });
export type DnsZone = z.infer<typeof dnsZoneSchema>;

export const dnsZoneListSchema = z.object({
  items: z.array(dnsZoneSchema).describe("Every zone of every connection, by name."),
  problems: z.array(z.object({ connection: z.string(), error: z.string() })).describe("Connections whose last check failed or that could not be asked (a revoked token, the provider down): their zones are missing from `items`."),
}).meta({ id: "DnsZoneList" });

// DNS records (task 12.2): the records of a managed zone, read from and written to the provider at once. Nothing is kept in Basecamp.
export const dnsRecordFields = {
  name: z.string().trim().min(1).max(255).describe("The name relative to the zone: `@` for the apex, `www`, `_sip._tcp`, `*`. Never the full name, never a trailing dot."),
  type: z.enum(dnsRecordTypes).describe(`One of ${dnsRecordTypes.join(", ")} (ALIAS at Porkbun only). The apex's NS records, SOA and any other type cannot be changed from here.`),
  value: z.string().trim().min(1).max(2000).describe("The record's value: an IP address for A and AAAA; a hostname without a trailing dot for CNAME, NS, ALIAS and the mail host of an MX; the text for TXT (no quotes); `weight port target` for SRV; `flags tag \"value\"` for CAA."),
  ttl: z.number().int().min(1).max(2147483647).nullable().describe(`Seconds. Null or omitted lets the provider choose. The providers' lowest: ${Object.entries(dnsMinTtl).map(([p, s]) => `${dnsProviderLabel(p)} ${s}`).join(", ")}.`),
  priority: z.number().int().min(0).max(65535).nullable().describe("MX and SRV only (MX defaults to 10, SRV to 0); null for the other types."),
};
export const createDnsRecordInputSchema = z.object({
  ...dnsRecordFields, ttl: dnsRecordFields.ttl.optional(), priority: dnsRecordFields.priority.optional(),
}).meta({ id: "CreateDnsRecordInput" });
export const updateDnsRecordInputSchema = z.object({
  name: dnsRecordFields.name.optional(), type: dnsRecordFields.type.optional(), value: dnsRecordFields.value.optional(),
  ttl: dnsRecordFields.ttl.optional(), priority: dnsRecordFields.priority.optional(),
}).meta({ id: "UpdateDnsRecordInput" });

export const dnsRecordSchema = z.object({
  id: z.string().describe("The provider's own id for the record."),
  name: z.string().describe("Relative to the zone: `@` for the apex."),
  type: z.string().describe("Any type the zone holds; only those in `dnsRecordTypes` are editable."),
  value: z.string(),
  ttl: z.number().int().nullable().describe("Seconds; null when the provider chooses."),
  priority: z.number().int().nullable(),
  proxied: z.boolean().nullable().describe("Cloudflare only: its proxy answers for the name. Shown, never set from here."),
  editable: z.boolean(),
  readOnlyReason: z.string().nullable().describe("Why it cannot be changed from here; null when it can."),
  usedBy: z.object({
    hostname: z.string(), project: z.object({ slug: z.string(), name: z.string() }), app: z.object({ slug: z.string(), name: z.string() }),
  }).nullable().describe("The app domain Basecamp serves on this name, if there is one."),
}).meta({ id: "DnsRecord" });
export type DnsRecord = z.infer<typeof dnsRecordSchema>;

const connectionRef = z.object({ id: idSchema(idPrefixes.dnsConnection), name: z.string() });

/** A write into a zone whose public nameservers are not its provider's: the change is made and kept there, and not seen until the nameservers move. */
export const dnsNotSeenSchema = z.object({
  answeredBy: z.string().describe("The nameservers that answer for the zone now."),
  connection: connectionRef.describe("The connection the change was written to: pointing the domain's nameservers at its provider makes the change seen."),
  provider: openEnum(dnsProviders),
  canSwitch: z.boolean().describe("True when a connected registrar lists the domain, so its nameservers can be switched from here (set them with `to` this connection)."),
  message: z.string().describe("What to tell the person: the change is not seen, and the choice of switching the nameservers to this provider or keeping them."),
}).meta({ id: "DnsNotSeen" });
export type DnsNotSeen = z.infer<typeof dnsNotSeenSchema>;
const notSeen = dnsNotSeenSchema.nullable().default(null).describe("Set when the zone is answered by other nameservers, so the change is not seen yet: ask the person whether to switch the nameservers or keep them. Null when the provider answers (and when an older server did not send it).");

/** What adding or changing a record answers: the record, and whether it is seen. */
export const dnsRecordWrittenSchema = dnsRecordSchema.extend({ notSeen }).meta({ id: "DnsRecordWritten" });

export const dnsRecordListSchema = z.object({ zone: dnsZoneSchema, items: z.array(dnsRecordSchema).describe("The apex first, then by name and type.") }).meta({ id: "DnsRecordList" });
export const dnsRecordDeletedSchema = z.object({ id: z.string(), deleted: z.literal(true) }).meta({ id: "DeletedDnsRecord" });

// Zone import (task 12.4): a BIND zone file read into a managed zone. A dry run answers with the standard plan; applying answers with each record's result.
export const importDnsZoneInputSchema = z.object({
  zoneFile: z.string().min(1).max(1_000_000).describe("The text of a BIND zone file, as Vercel, Cloudflare and most hosts export it: `$ORIGIN`, `$TTL`, relative or absolute names, `@`, a blank name for the same as above, comments, parentheses across lines, quoted TXT strings. A, AAAA, CNAME, MX, TXT, CAA, SRV and NS below the apex are imported, and ALIAS into a Porkbun zone; the apex SOA and NS and other types are skipped and listed, and so is an ALIAS another provider cannot hold or that clashes with the zone. One bad line refuses the whole import, and so does a file of more than " + dnsLimits.maxImportRecords + " records (import it in parts)."),
}).meta({ id: "ImportDnsZoneInput" });

export const dnsImportResultSchema = z.object({
  zone: z.string(),
  added: z.number().int(), changed: z.number().int(), left: z.number().int().describe("Records the zone already had, the same."), failed: z.number().int(),
  results: z.array(z.object({
    line: z.number().int().describe("The line of the zone file; in a copy, the record's place in the source zone's list."),
    action: z.enum(["add", "change", "leave"]),
    name: z.string(), type: z.string(), value: z.string(),
    ok: z.boolean(),
    error: z.string().nullable().describe("The provider's reason when this record failed; null otherwise. A failure does not stop the others."),
    note: z.string().nullable().describe("What was adjusted, for example a TTL raised to the provider's lowest."),
  })),
  skipped: z.array(z.object({ line: z.number().int(), text: z.string(), why: z.string() })).describe("Lines (in a copy, records) that were not imported, with why."),
  notSeen,
}).meta({ id: "DnsImportResult" });
export type DnsImportResult = z.infer<typeof dnsImportResultSchema>;

// Zone export: a zone's records, read from the provider now, written out as a BIND zone file that the import reads back.
export const dnsZoneExportSchema = z.object({
  zone: z.string(),
  provider: openEnum(dnsProviders),
  connection: connectionRef,
  exportedAt: timestamp,
  records: z.number().int().describe("How many records the file holds: every record the provider lists, read-only ones included."),
  zoneFile: z.string().describe("The BIND zone file: `$ORIGIN` and `$TTL`, then one line per record with its name relative to the zone (`@` for the apex), TTL, `IN`, type and value. Hostnames end in a dot; TXT is quoted in strings of at most 255 bytes. A record whose TTL the provider chooses takes the `$TTL`."),
}).meta({ id: "DnsZoneExport" });
export type DnsZoneExport = z.infer<typeof dnsZoneExportSchema>;

// Moving a domain's DNS: make a zone at a provider, copy a zone from one connection to another, and read and set the domain's nameservers at its registrar.
const domainName = (message: string) => z.string().trim().toLowerCase().max(253).regex(/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/, message);
const zoneName = domainName("A zone is a domain name such as example.com, without a trailing dot.");
const hostname = domainName("A nameserver is a hostname such as ns1.example.net, without a trailing dot.");
const connectionInput = z.string().min(1).max(100);
const withProvider = z.object({ connection: connectionRef, provider: openEnum(dnsProviders) });

export const createDnsZoneInputSchema = z.object({ name: zoneName.describe("The zone's name, for example `example.com`.") }).meta({ id: "CreateDnsZoneInput" });

export const copyDnsZoneInputSchema = z.object({
  to: connectionInput.describe("The connection to copy into, by id or name. When its provider has no such zone it is made first (DigitalOcean only)."),
  from: connectionInput.optional().describe("The connection to copy from, by id or name. Left out: the one whose provider answers for the zone now, else the one that lists it."),
}).meta({ id: "CopyDnsZoneInput" });

export const dnsZoneCopyResultSchema = dnsImportResultSchema.extend({
  from: withProvider, to: withProvider,
  created: z.boolean().describe("True when the zone was made at `to` before the records were copied."),
  converted: z.array(z.object({
    name: z.string(), type: z.string().describe("ALIAS, or a CNAME at the apex (Cloudflare flattens it)."), value: z.string().describe("The name it pointed to."),
    records: z.array(z.string()).describe("What it became at `to`, `TYPE value`: the target's addresses when it was copied."),
    note: z.string(),
  })).describe("Records the target cannot hold as they are (an ALIAS anywhere but Porkbun), turned into the A and AAAA records they answered with. They do not follow later changes to the target's addresses."),
}).meta({ id: "DnsZoneCopyResult" });
export type DnsZoneCopyResult = z.infer<typeof dnsZoneCopyResultSchema>;

export const dnsNameserversSchema = z.object({
  zone: z.string(),
  registrar: z.object({
    connection: connectionRef, provider: openEnum(dnsProviders),
    nameservers: z.array(z.string()).nullable().describe("The nameservers the registry has for the domain, set at the registrar; null when it could not be asked (see `error`)."),
    dnssec: z.boolean().nullable().describe("True when DNSSEC records (DS) are set at the registry: switching the nameservers would then break the domain until DNSSEC is turned off. Null when it could not be asked."),
    error: z.string().nullable().describe("Why the registrar could not be asked (its reason, never a token); null otherwise."),
  }).nullable().describe("The connected registrar that lists the domain (a Porkbun connection). Null when none does: the nameservers are then set wherever the domain is registered."),
  answering: z.array(z.string()).nullable().describe("The nameservers that answer for the domain publicly now; null when the lookup failed."),
  providers: z.array(z.object({
    connection: connectionRef, provider: openEnum(dnsProviders),
    holdsZone: z.boolean().describe("The provider has the zone, so the nameservers can point at it once its records are right."),
    nameservers: z.array(z.string()).describe("The provider's nameservers for the zone: DigitalOcean's and Porkbun's are the same for every zone; Cloudflare's are the pair it gave the zone, and none when it does not hold it."),
    answering: z.boolean().describe("These are the nameservers answering now."),
    error: z.string().nullable().describe("Why the provider's nameservers could not be read; null otherwise."),
  })).describe("Each connection, in the order they were made."),
}).meta({ id: "DnsNameservers" });
export type DnsNameservers = z.infer<typeof dnsNameserversSchema>;

export const setDnsNameserversInputSchema = z.object({
  to: connectionInput.optional().describe("The connection whose provider is to answer for the domain: its nameservers are set. It must hold the zone; copy the zone there first."),
  nameservers: z.array(hostname).min(2).max(13).optional().describe("The nameservers to set instead, for a provider that is not connected."),
  force: z.boolean().optional().describe("Switch even when the provider answering now has records the new one lacks (`dns_records_missing`), or when Basecamp cannot tell what the nameservers answering now serve (`dns_answering_unknown`). Only when the person has seen what would stop answering and said to go ahead."),
}).meta({ id: "SetDnsNameserversInput" });

export const dnsNameserversChangeSchema = z.object({
  zone: z.string(),
  registrar: connectionRef,
  before: z.array(z.string()).describe("The nameservers the registry had."),
  nameservers: z.array(z.string()).describe("The nameservers set."),
  changed: z.boolean().describe("False when the registry already had these, and nothing was sent."),
  to: withProvider.nullable().describe("The connection whose nameservers these are; null when they are not a connected provider's."),
  missing: z.array(z.string()).describe("Records the provider answering now has and the new one lacks, `TYPE name value`: names that stop answering, or answer differently, once resolvers follow the change."),
}).meta({ id: "DnsNameserversChange" });
export type DnsNameserversChange = z.infer<typeof dnsNameserversChangeSchema>;
