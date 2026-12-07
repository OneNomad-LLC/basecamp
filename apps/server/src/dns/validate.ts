import { isIPv4, isIPv6 } from "node:net";
import { dnsMinTtl, dnsProviderLabel, dnsRecordTypes, type DnsProvider } from "@onenomad/schema/entities/dns";
import { absolute, caaParts, caaValue, noDot, srvParts, type DnsRecord, type DnsRecordInput } from "./adapter.ts";

// What a record must be before any provider is called (task 12.2). Pure: the records the zone holds now come in, a normalised record or the reasons it is not
// valid go out. Providers each refuse some of this in their own words; saying it here is the same on all three and costs no call.

export interface Issue { path: string; message: string }
export type Checked = DnsRecordInput & { ttl: number | null; priority: number | null };

const nameLabel = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
const hostName = (h: string): boolean => h.length <= 253 && h.split(".").every((l) => nameLabel.test(l));
const caaTags = ["issue", "issuewild", "iodef"];
/** The types that say where a name goes. An ALIAS allows none of the others beside it, and none of them allows an ALIAS (Porkbun's rule); MX, TXT, NS and CAA may share its name. */
const addressing = ["A", "AAAA", "CNAME", "ALIAS"];
/** Why a provider refuses an ALIAS record; null for Porkbun, the one provider that has the type. */
const noAlias: Record<DnsProvider, string | null> = {
  porkbun: null,
  digitalocean: "DigitalOcean has no ALIAS records: add A and AAAA records, or a CNAME below the apex.",
  cloudflare: "Cloudflare has no ALIAS type: add a CNAME, which Cloudflare flattens at the apex.",
};

/** Why a record cannot be changed from here; null when it can. */
export function readOnlyReason(r: Pick<DnsRecord, "name" | "type">): string | null {
  if (r.type === "SOA") return "The SOA record is kept by the provider.";
  if (!(dnsRecordTypes as readonly string[]).includes(r.type)) return `${r.type} records are shown and not changed from here.`;
  if (r.name === "@" && r.type === "NS") return "The apex NS records name the zone's nameservers. They are changed where the domain is registered.";
  return null;
}

/** Why a name cannot have a CNAME and other records: `adding` a CNAME where there are records, or another record where there is a CNAME. */
const cnameClash = (fullName: string, beside: readonly DnsRecord[], adding: boolean): string =>
  adding
    ? `${fullName} already has ${[...new Set(beside.map((o) => o.type))].join(", ")} records, and a CNAME cannot sit beside other records. Remove them first, or use another name.`
    : `${fullName} is a CNAME, and nothing else can be at a name that has one. Remove the CNAME first, or use another name.`;

/** The record as a provider should get it, with what is wrong with it. `others` are the zone's other records (not the one being changed). */
export function checkRecord(zone: string, provider: DnsProvider, input: DnsRecordInput, others: readonly DnsRecord[]): { record: Checked; issues: Issue[]; clash: string | null } {
  const issues: Issue[] = [];
  const bad = (path: string, message: string) => { issues.push({ path, message }); };
  const type = input.type.toUpperCase();
  const name = input.name.trim().toLowerCase();
  let value = input.value.trim();
  let priority = input.priority ?? null;
  const ttl = input.ttl ?? null;

  if (name !== "@") {
    const labels = name.split(".");
    if (name.endsWith(".")) bad("name", "Leave the trailing dot off the name.");
    else if (name === zone || name.endsWith(`.${zone}`)) bad("name", `Give the name relative to the zone: \`www\`, not \`www.${zone}\`; \`@\` for ${zone} itself.`);
    else if (!labels.every((l, i) => (l === "*" && i === 0) || nameLabel.test(l)) || name.length > 253) bad("name", "A name is letters, digits, hyphens and underscores in labels of at most 63 characters, with `*` only as the first label.");
  }

  const refused = type === "ALIAS" ? noAlias[provider] : null;
  if (refused) bad("type", refused);
  if (type === "A" && !isIPv4(value)) bad("value", "An A record holds an IPv4 address, for example 203.0.113.10.");
  else if (type === "AAAA" && !isIPv6(value)) bad("value", "An AAAA record holds an IPv6 address, for example 2001:db8::10.");
  else if (type === "CNAME" || type === "NS" || type === "MX" || type === "ALIAS") {
    const host = noDot(value).toLowerCase();
    const a = type === "ALIAS" ? "An" : "A";
    if (!hostName(host)) bad("value", `${a} ${type} record holds a hostname such as ${type === "MX" ? "mail.example.com" : "target.example.com"}, without a trailing dot, an address or a path.`);
    else if (isIPv4(host)) bad("value", `${a} ${type} record holds a hostname, not an IP address.`);
    value = host;
  } else if (type === "SRV") {
    const s = srvParts(value);
    if (!s || !hostName(s.target.toLowerCase()) || s.port > 65535 || s.weight > 65535) bad("value", "An SRV value is `weight port target`, for example `10 5060 sip.example.com`.");
    else value = `${s.weight} ${s.port} ${s.target.toLowerCase()}`;
  } else if (type === "CAA") {
    const c = caaParts(value);
    if (!c || !caaTags.includes(c.tag.toLowerCase()) || c.flags > 255) bad("value", 'A CAA value is `flags tag "value"` with the tag issue, issuewild or iodef, for example `0 issue "letsencrypt.org"`.');
    else value = caaValue(c.flags, c.tag.toLowerCase(), c.value);
  }

  if (type === "MX") priority ??= 10;
  else if (type === "SRV") priority ??= 0;
  else if (priority !== null) bad("priority", "Priority applies to MX and SRV records only.");

  const min = dnsMinTtl[provider];
  if (ttl !== null && ttl < min && !(provider === "cloudflare" && ttl === 1)) bad("ttl", `${dnsProviderLabel(provider)} does not accept a TTL below ${min} seconds. Leave it out to let the provider choose.`);

  if (type === "CNAME" && name === "@") bad("name", "The apex cannot be a CNAME: it holds the zone's NS and SOA records. Use A and AAAA records, or CNAME a name below it.");

  const beside = others.filter((o) => o.name === name);
  const full = absolute(name, zone);
  const pointing = [...new Set(beside.filter((o) => addressing.includes(o.type)).map((o) => o.type))];
  let clash: string | null = null;
  if (type === "CNAME" && beside.length) clash = cnameClash(full, beside, true);
  else if (type !== "CNAME" && beside.some((o) => o.type === "CNAME")) clash = cnameClash(full, beside, false);
  else if (type === "ALIAS" && pointing.length) clash = `${full} already has ${pointing.join(", ")} records, and an ALIAS cannot sit beside an A, AAAA, CNAME or another ALIAS. Remove them first, or use another name.`;
  else if (addressing.includes(type) && pointing.includes("ALIAS")) clash = `${full} is an ALIAS, and no A, AAAA or CNAME record can sit beside one. Remove the ALIAS first, or use another name.`;

  return { record: { name, type, value, ttl, priority }, issues, clash };
}
