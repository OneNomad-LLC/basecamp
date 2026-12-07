import { dnsCredentialsInputSchema, dnsProviderLabel, dnsRecordFields, importDnsZoneInputSchema, type DnsConnection, type DnsRecord } from "@onenomad/schema/entities/dns";
import { z } from "zod";
import { tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// DNS connections (phase 12): the account's links to DigitalOcean, Porkbun and Cloudflare. The owner's alone. A token that goes in is never returned.
const connection = z.string().min(1).describe("The connection's name or id (`dns_...`), from list_dns_connections.");
const credentials = dnsCredentialsInputSchema.describe("`provider` and its secret: `digitalocean` or `cloudflare` with `token`; `porkbun` with `apiKey` and `secretKey` (API Access must also be switched on at Porkbun, for the whole account or for each domain, or the domain is listed read-only). The secret is stored encrypted and never shown again, so do not repeat it in a reply.");

const zone = z.string().min(1).describe("The zone's name, for example `example.com`, from list_dns_zones.");
const recordFields = { ...dnsRecordFields, ttl: dnsRecordFields.ttl.optional(), priority: dnsRecordFields.priority.optional() };
const recordLine = (r: DnsRecord): string => `${r.type} ${r.name} -> ${r.value}${r.priority === null ? "" : ` (priority ${r.priority})`}, TTL ${r.ttl ?? "auto"}, id ${r.id}`;
const zonesText = (c: Pick<DnsConnection, "zones">): string => (c.zones.length ? c.zones.map((z) => (z.writable ? z.name : `${z.name} (read-only)`)).join(", ") : "no zones");
const line = (c: DnsConnection): string => `${c.name} -> ${dnsProviderLabel(c.provider)}; ${zonesText(c)}; ${c.lastError ? `failing: ${c.lastError}` : "ok"}`;

export const dnsTools: ToolDef[] = [
  tool({
    name: "list_dns_connections", title: "List the DNS connections", ops: ["dnsConnectionsList"], input: z.object({}),
    description: "The account's DNS connections: each one's provider (DigitalOcean, Porkbun or Cloudflare), the zones it reached when last checked (a zone marked read-only is visible but cannot be changed, for example a Porkbun domain with API Access off) and its last error. Tokens are never shown. Needs the `domains` scope and the owner. Returns `{ items }`.",
    run: async (_a, { client, signal }) => { const l = await client.dnsConnectionsList({ signal }); return read(l, `${plural(l.items.length, "DNS connection")}${l.items.map((c) => `\n${line(c)}`).join("")}`); },
  }),
  tool({
    name: "connect_dns_provider", title: "Connect a DNS provider", ops: ["dnsConnectionsCreate"],
    input: z.object({ name: z.string().min(1).max(60).describe("A name, unique in the account."), credentials }),
    description: "Connect a DigitalOcean, Porkbun or Cloudflare account so its zones can be managed from here. The token is checked with the provider first (a refused token comes back with the provider's reason) and stored encrypted. A zone another connection already reaches is refused. Basecamp only calls the provider's API; it never answers DNS. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsConnectionsCreate({ body: { name: a.name, credentials: a.credentials }, dryRun: dry(a), signal }), (c) => `Connected ${line(c)}.`),
  }),
  tool({
    name: "update_dns_connection", title: "Rename a DNS connection or replace its token", ops: ["dnsConnectionsUpdate"], idempotent: true,
    input: z.object({ connection, name: z.string().min(1).max(60).optional(), credentials: credentials.optional().describe("A new token for the same provider; it is checked first.") }),
    description: "Rename a connection, or replace its token. Fields left out are kept. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsConnectionsUpdate({ params: { connection: a.connection }, body: dropUndefined({ name: a.name, credentials: a.credentials }), dryRun: dry(a), signal }), (c) => `Updated ${line(c)}.`),
  }),
  tool({
    name: "disconnect_dns_provider", title: "Disconnect a DNS provider", ops: ["dnsConnectionsDelete"], destructive: true, idempotent: true, input: z.object({ connection }),
    description: "Forget a connection's token. Every record stays at the provider; Basecamp changes nothing there. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsConnectionsDelete({ params: { connection: a.connection }, dryRun: dry(a), signal }), () => `Disconnected ${a.connection}. Its records are still at the provider.`),
  }),
  tool({
    name: "test_dns_connection", title: "Test a DNS connection", ops: ["dnsConnectionsTest"], input: z.object({ connection }),
    description: "Check a connection's token with its provider now and list its zones. Returns `{ ok, error, zones }`; `error` is the provider's reason and never the token. Needs the `domains` scope and the owner.",
    run: async (a, { client, signal }) => written(await client.dnsConnectionsTest({ params: { connection: a.connection }, dryRun: dry(a), signal }), (r) => (r.ok ? `${a.connection} works: ${zonesText(r)}.` : `${a.connection} did not pass: ${r.error}`)),
  }),
  tool({
    name: "list_dns_zones", title: "List the DNS zones", ops: ["dnsZonesList"],
    input: z.object({ refresh: z.boolean().optional().describe("Ask every provider now and keep what it says. Default false: the zones each connection reached when it was last checked (connecting, test_dns_connection, replacing the token).") }),
    description: "The zones of every connection with their provider, as each reached them when it was last checked; with `refresh: true`, asking each provider now. A connection whose last check failed, or that cannot be asked, is in `problems` and its zones are not listed. Needs the `domains` scope and the owner. Returns `{ items, problems }`.",
    run: async (a, { client, signal }) => { const l = await client.dnsZonesList({ ...(a.refresh && { query: { refresh: true } }), signal }); return read(l, `${plural(l.items.length, "zone")}${l.items.map((z) => `\n${z.name} (${dnsProviderLabel(z.provider)}, ${z.connection.name}${z.writable ? "" : ", read-only"})`).join("")}${l.problems.map((p) => `\n${p.connection}: ${p.error}`).join("")}`); },
  }),
  // Records (task 12.2)
  tool({
    name: "list_dns_records", title: "List a DNS zone's records", ops: ["dnsRecordsList"], input: z.object({ zone }),
    description: "A zone's records, read from the provider now: id, name (relative to the zone, `@` for the apex), type, value, TTL, priority, and `usedBy`, the app domain Basecamp serves on that name. `editable: false` records (the apex NS, SOA, types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS) are shown and cannot be changed. Needs the `domains` scope and the owner. Returns `{ zone, items }`.",
    run: async (a, { client, signal }) => { const l = await client.dnsRecordsList({ params: { zone: a.zone }, signal }); return read(l, `${plural(l.items.length, "record")} in ${l.zone.name}${l.zone.writable ? "" : " (read-only)"}${l.items.map((r) => `\n${recordLine(r)}${r.usedBy ? ` [used by ${r.usedBy.app.name}]` : ""}${r.editable ? "" : " [read-only]"}`).join("")}`); },
  }),
  tool({
    name: "add_dns_record", title: "Add a DNS record", ops: ["dnsRecordsAdd"], input: z.object({ zone, ...recordFields }),
    description: "Add a record to a managed zone, applied at the provider at once. The value is checked first and nothing is sent when it is wrong: an IP for A and AAAA, a hostname for CNAME, MX and NS, no CNAME beside other records of the same name, no record at a name that has a CNAME, the provider's lowest TTL. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsAdd({ params: { zone: a.zone }, body: dropUndefined({ name: a.name, type: a.type, value: a.value, ttl: a.ttl, priority: a.priority }), dryRun: dry(a), signal }), (r) => `Added ${recordLine(r)} to ${a.zone}.`),
  }),
  tool({
    name: "update_dns_record", title: "Change a DNS record", ops: ["dnsRecordsUpdate"], idempotent: true,
    input: z.object({ zone, record: z.string().min(1).describe("The record's id, from list_dns_records."), name: recordFields.name.optional(), type: recordFields.type.optional(), value: recordFields.value.optional(), ttl: recordFields.ttl, priority: recordFields.priority }),
    description: "Change a record of a managed zone; fields left out keep their value. Checked like add_dns_record, and applied at the provider at once. The apex NS and SOA cannot be changed. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsUpdate({ params: { zone: a.zone, record: a.record }, body: dropUndefined({ name: a.name, type: a.type, value: a.value, ttl: a.ttl, priority: a.priority }), dryRun: dry(a), signal }), (r) => `Changed to ${recordLine(r)} in ${a.zone}.`),
  }),
  tool({
    name: "delete_dns_record", title: "Delete a DNS record", ops: ["dnsRecordsRemove"], destructive: true, idempotent: true, input: z.object({ zone, record: z.string().min(1).describe("The record's id, from list_dns_records.") }),
    description: "Delete a record at the provider at once. The apex NS and SOA cannot be deleted. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsRemove({ params: { zone: a.zone, record: a.record }, dryRun: dry(a), signal }), () => `Deleted record ${a.record} from ${a.zone}.`),
  }),
  tool({
    name: "import_dns_zone", title: "Import a zone file into a DNS zone", ops: ["dnsZoneImport"],
    input: z.object({ zone, zone_file: importDnsZoneInputSchema.shape.zoneFile }),
    description: "Import a BIND zone file (what Vercel, Cloudflare and most hosts export) into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA or CNAME value for another) or left alone when the zone already has it; the apex SOA and NS and other types are skipped and listed. Every record is checked first and a bad line is refused with its line number before anything is sent. Applied record by record: one provider failure is reported and the rest go on. Needs the `domains` scope and the owner. Call with `dry_run: true` first: the plan lists what would be added, changed and left alone, and the skipped lines.",
    run: async (a, { client, signal }) => written(await client.dnsZoneImport({ params: { zone: a.zone }, body: { zoneFile: a.zone_file }, dryRun: dry(a), signal }),
      (r) => `Imported into ${r.zone}: ${r.added} added, ${r.changed} changed, ${r.left} already there, ${r.skipped.length} skipped, ${r.failed} failed.${r.results.filter((x) => !x.ok).map((x) => `\nLine ${x.line} (${x.type} ${x.name}): ${x.error}`).join("")}`),
  }),
];
