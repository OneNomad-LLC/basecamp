import { createDnsZoneInputSchema, dnsCredentialsInputSchema, dnsProviderLabel, dnsRecordFields, importDnsZoneInputSchema, setDnsNameserversInputSchema, type DnsConnection, type DnsNotSeen, type DnsRecord } from "@onenomad/schema/entities/dns";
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
/** A write the domain's nameservers do not serve: the agent asks the person, and switches only on a yes. */
const unseen = (zone: string, n: DnsNotSeen | null): string => (!n ? "" : n.canSwitch
  ? `\n${n.message} Ask the person whether to switch the nameservers to ${dnsProviderLabel(n.provider)} or keep them. Only if they say switch, call set_dns_nameservers with zone "${zone}" and to "${n.connection.name}" (dry_run first).`
  : `\n${n.message} Tell the person: Basecamp cannot switch these nameservers, since no connected registrar lists the domain.`);
const nameserverWord = (ns: readonly string[] | null): string => (ns === null ? "unknown" : ns.length ? ns.join(", ") : "none");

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
    description: "A zone's records, read from the provider now: id, name (relative to the zone, `@` for the apex), type, value, TTL, priority, and `usedBy`, the app domain Basecamp serves on that name. `editable: false` records (the apex NS, SOA, types other than A, AAAA, CNAME, MX, TXT, CAA, SRV, NS and Porkbun's ALIAS) are shown and cannot be changed. Needs the `domains` scope and the owner. Returns `{ zone, items }`.",
    run: async (a, { client, signal }) => { const l = await client.dnsRecordsList({ params: { zone: a.zone }, signal }); return read(l, `${plural(l.items.length, "record")} in ${l.zone.name}${l.zone.writable ? "" : " (read-only)"}${l.items.map((r) => `\n${recordLine(r)}${r.usedBy ? ` [used by ${r.usedBy.app.name}]` : ""}${r.editable ? "" : " [read-only]"}`).join("")}`); },
  }),
  tool({
    name: "add_dns_record", title: "Add a DNS record", ops: ["dnsRecordsAdd"], input: z.object({ zone, ...recordFields }),
    description: "Add a record to a managed zone, applied at the provider at once. The value is checked first and nothing is sent when it is wrong: an IP for A and AAAA, a hostname for CNAME, MX, NS and ALIAS, no CNAME beside other records of the same name, no record at a name that has a CNAME, no A, AAAA, CNAME or second ALIAS beside an ALIAS, the provider's lowest TTL. ALIAS (a name, the apex included, pointing at a hostname) is Porkbun's only: DigitalOcean and Cloudflare refuse it. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsAdd({ params: { zone: a.zone }, body: dropUndefined({ name: a.name, type: a.type, value: a.value, ttl: a.ttl, priority: a.priority }), dryRun: dry(a), signal }), (r) => `Added ${recordLine(r)} to ${a.zone}.${unseen(a.zone, r.notSeen)}`),
  }),
  tool({
    name: "update_dns_record", title: "Change a DNS record", ops: ["dnsRecordsUpdate"], idempotent: true,
    input: z.object({ zone, record: z.string().min(1).describe("The record's id, from list_dns_records."), name: recordFields.name.optional(), type: recordFields.type.optional(), value: recordFields.value.optional(), ttl: recordFields.ttl, priority: recordFields.priority }),
    description: "Change a record of a managed zone; fields left out keep their value. Checked like add_dns_record, and applied at the provider at once. The apex NS and SOA cannot be changed. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsUpdate({ params: { zone: a.zone, record: a.record }, body: dropUndefined({ name: a.name, type: a.type, value: a.value, ttl: a.ttl, priority: a.priority }), dryRun: dry(a), signal }), (r) => `Changed to ${recordLine(r)} in ${a.zone}.${unseen(a.zone, r.notSeen)}`),
  }),
  tool({
    name: "delete_dns_record", title: "Delete a DNS record", ops: ["dnsRecordsRemove"], destructive: true, idempotent: true, input: z.object({ zone, record: z.string().min(1).describe("The record's id, from list_dns_records.") }),
    description: "Delete a record at the provider at once. The apex NS and SOA cannot be deleted. The plan warns when the name is an address of an app. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsRecordsRemove({ params: { zone: a.zone, record: a.record }, dryRun: dry(a), signal }), () => `Deleted record ${a.record} from ${a.zone}.`),
  }),
  tool({
    name: "import_dns_zone", title: "Import a zone file into a DNS zone", ops: ["dnsZoneImport"],
    input: z.object({ zone, zone_file: importDnsZoneInputSchema.shape.zoneFile }),
    description: "Import a BIND zone file (what Vercel, Cloudflare and most hosts export, or export_dns_zone) into a managed zone, for moving a zone off a host Basecamp cannot reach. Each record is added, changed (one A, AAAA, CNAME or ALIAS value for another) or left alone when the zone already has it; the apex SOA and NS and other types are skipped and listed, and so is an ALIAS anywhere but Porkbun or one that clashes with the zone. Every record is checked first and a bad line is refused with its line number before anything is sent. Applied record by record: one provider failure is reported and the rest go on. Needs the `domains` scope and the owner. Call with `dry_run: true` first: the plan lists what would be added, changed and left alone, and the skipped lines.",
    run: async (a, { client, signal }) => written(await client.dnsZoneImport({ params: { zone: a.zone }, body: { zoneFile: a.zone_file }, dryRun: dry(a), signal }),
      (r) => `Imported into ${r.zone}: ${r.added} added, ${r.changed} changed, ${r.left} already there, ${r.skipped.length} skipped, ${r.failed} failed.${r.results.filter((x) => !x.ok).map((x) => `\nLine ${x.line} (${x.type} ${x.name}): ${x.error}`).join("")}${unseen(r.zone, r.notSeen)}`),
  }),
  tool({
    name: "export_dns_zone", title: "Export a DNS zone as a zone file", ops: ["dnsZoneExport"], input: z.object({ zone }),
    description: "A zone's records, read from the provider now, as a BIND zone file: every record it lists, the apex NS, SOA and types Basecamp does not edit included, with names relative to the zone and hostnames ending in a dot. import_dns_zone reads the file back. Changes nothing. Needs the `domains` scope and the owner. Returns `{ zone, provider, connection, exportedAt, records, zoneFile }`.",
    run: async (a, { client, signal }) => { const e = await client.dnsZoneExport({ params: { zone: a.zone }, signal }); return read(e, `${e.zone} at ${dnsProviderLabel(e.provider)} (${e.connection.name}), ${plural(e.records, "record")}:\n${e.zoneFile}`); },
  }),
  // Moving a domain's DNS
  tool({
    name: "create_dns_zone", title: "Make a DNS zone at a provider", ops: ["dnsZonesCreate"],
    input: z.object({ connection: connection.describe("The connection to make the zone at (DigitalOcean only), by name or id."), name: createDnsZoneInputSchema.shape.name }),
    description: "Make an empty zone at a DigitalOcean connection, ready for records before the domain's nameservers point there. A Porkbun zone is a domain registered at Porkbun, and Cloudflare zones are not made from here, so both are refused. copy_dns_zone makes the zone itself when needed. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsZonesCreate({ params: { connection: a.connection }, body: { name: a.name }, dryRun: dry(a), signal }), (z) => `Made the zone ${z.name} at ${dnsProviderLabel(z.provider)} (${z.connection.name}).${z.servedElsewhere ? ` It is not answered yet: ${z.servedElsewhere} answer for ${z.name}.` : ""}`),
  }),
  tool({
    name: "copy_dns_zone", title: "Copy a DNS zone to another connection", ops: ["dnsZoneCopy"],
    input: z.object({ zone, to: connection.describe("The connection to copy into."), from: connection.optional().describe("The connection to copy from. Default: the one whose provider answers for the zone now; when only a provider that does not answer has the zone, the copy is refused (its records are not the live ones) unless you name it here.") }),
    description: "Copy a zone's records to another connection, making the zone there first when it has none (DigitalOcean only). Records are added, changed or left alone, never deleted. The apex NS and SOA, types Basecamp does not copy and records the target refuses are skipped with the reason; an ALIAS is copied as it is into Porkbun, and for another target it (or Cloudflare's CNAME at the apex) is resolved now to A and AAAA records, listed in `converted`, which do not follow later changes to the target's addresses. Nothing is seen until the nameservers move (set_dns_nameservers). Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsZoneCopy({ params: { zone: a.zone }, body: dropUndefined({ to: a.to, from: a.from }), dryRun: dry(a), signal }),
      (r) => [`Copied ${r.zone} from ${r.from.connection.name} to ${r.to.connection.name}${r.created ? " (the zone was made there first)" : ""}: ${r.added} added, ${r.changed} changed, ${r.left} already there, ${r.skipped.length} skipped, ${r.converted.length} converted, ${r.failed} failed.`,
        ...r.converted.map((c) => `${c.type} ${c.name} -> ${c.value} became ${c.records.join(", ")}. ${c.note}`), ...r.skipped.map((s) => `Skipped ${s.text}: ${s.why}`),
        ...r.results.filter((x) => !x.ok).map((x) => `${x.type} ${x.name} failed: ${x.error}`)].join("\n") + unseen(r.zone, r.notSeen)),
  }),
  tool({
    name: "get_dns_nameservers", title: "Read a domain's nameservers", ops: ["dnsNameserversGet"], input: z.object({ zone }),
    description: "Where a domain's DNS is answered from: the nameservers set at its registrar (a connected Porkbun that lists it) and whether DNSSEC is on there, the nameservers answering publicly now, and each connection's nameservers for the zone and whether it has the zone. Needs the `domains` scope and the owner. Returns `{ zone, registrar, answering, providers }`.",
    run: async (a, { client, signal }) => {
      const n = await client.dnsNameserversGet({ params: { zone: a.zone }, signal });
      const reg = n.registrar ? `At the registrar (${n.registrar.connection.name}): ${n.registrar.error ?? `${nameserverWord(n.registrar.nameservers)}; DNSSEC ${n.registrar.dnssec ? "on" : "off"}`}.` : "No connected registrar lists it.";
      return read(n, [`${n.zone}. ${reg} Answering now: ${nameserverWord(n.answering)}.`, ...n.providers.map((p) => `${p.connection.name} (${dnsProviderLabel(p.provider)}): ${p.holdsZone ? "has the zone" : "does not have the zone"}; ${p.error ?? nameserverWord(p.nameservers)}${p.answering ? "; answering" : ""}`)].join("\n"));
    },
  }),
  tool({
    name: "set_dns_nameservers", title: "Switch a domain's nameservers", ops: ["dnsNameserversSet"], destructive: true, idempotent: true,
    input: z.object({ zone, to: connection.optional().describe("The connection whose provider is to answer for the domain. It must have the zone (copy_dns_zone first)."), nameservers: setDnsNameserversInputSchema.shape.nameservers, force: z.boolean().optional().describe("Only when the person has seen the missing records and said to go ahead: switches even when the new provider lacks records that answer now, or Basecamp cannot read what answers now.") }),
    description: "Set a domain's nameservers at its registrar (a connected Porkbun that lists it): `to` a connection, or `nameservers` by name. Refused when the target does not have the zone, when DNSSEC is on at the registry, and when no connected registrar lists the domain; also, unless `force`, when the new provider lacks records that answer now (`dns_records_missing`: copy them first) or the nameservers answering now are not a connected provider's (`dns_answering_unknown`). The plan lists the records the provider answering now has and the new one lacks. Resolvers follow within hours. Ask the person before switching. Needs the `domains` scope and the owner. Call with `dry_run: true` first.",
    run: async (a, { client, signal }) => written(await client.dnsNameserversSet({ params: { zone: a.zone }, body: dropUndefined({ to: a.to, nameservers: a.nameservers, force: a.force }), dryRun: dry(a), signal }),
      (r) => (r.changed ? `Set the nameservers of ${r.zone} at ${r.registrar.name} to ${r.nameservers.join(", ")}${r.to ? ` (${r.to.connection.name})` : ""}; they were ${r.before.join(", ")}. Resolvers follow within hours.${r.missing.length ? `\nMissing at the new provider: ${r.missing.join("; ")}` : ""}` : `${r.zone} already had these nameservers; nothing was sent.`)),
  }),
];
