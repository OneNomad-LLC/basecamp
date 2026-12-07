import { dnsMinTtl } from "@onenomad/schema/entities/dns";
import { absolute, arr, callProvider, MAX_RECORD_PAGES, caaParts, caaValue, DnsProviderError, hostnameTypes, noDot, num, obj, refusal, relative, srvParts, str, type DnsAdapter, type DnsAdapterOptions, type DnsRecord, type DnsRecordInput, type DnsZoneInfo } from "./adapter.ts";

// Cloudflare API v4 (https://developers.cloudflare.com/api/): zones and their dns_records. Bearer token. A record's name comes back fully qualified, a TTL of 1
// means "automatic", a TXT value comes back as quoted strings of up to 255 bytes (a long one as several) and is sent as one, and SRV and CAA records are written as a `data` object. Records Basecamp creates are not proxied (an
// orange-cloud record would answer with Cloudflare's addresses, not the ones given); whether an existing record is proxied is shown and never changed here.

const NAME = "Cloudflare";
const badToken = [6003, 6111, 9106, 9109];

export class CloudflareAdapter implements DnsAdapter {
  private readonly base: string;
  private readonly ids = new Map<string, string>();
  private readonly token: string;
  private readonly o: DnsAdapterOptions;
  constructor(token: string, o: DnsAdapterOptions = {}) { this.token = token; this.o = o; this.base = o.baseUrl ?? "https://api.cloudflare.com"; }

  private async call(method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
    const { status, json } = await callProvider(NAME, this.base, { method, path: `/client/v4${path}`, headers: { authorization: `Bearer ${this.token}` }, ...(body === undefined ? {} : { body }) }, [this.token], this.o);
    const j = obj(json);
    if (status >= 200 && status < 300 && j.success !== false) return j;
    const errors = arr(j.errors).map((e) => obj(e));
    const reason = errors.map((e) => str(e.message)).filter(Boolean).join("; ");
    throw refusal(NAME, errors.some((e) => badToken.includes(Number(e.code))) ? 401 : status, reason, [this.token]);
  }

  private async pages(path: string, per: number): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; page < MAX_RECORD_PAGES; page++) {
      const j = await this.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=${per}&page=${page}`);
      all.push(...arr(j.result));
      if (page >= (num(obj(j.result_info).total_pages) ?? 1)) break;
    }
    return all;
  }

  async listZones(): Promise<DnsZoneInfo[]> {
    const zones = (await this.pages("/zones", 50)).flatMap((z) => { const o = obj(z); const name = str(o.name)?.toLowerCase(); return name ? [{ name, id: String(o.id) }] : []; });
    for (const z of zones) this.ids.set(z.name, z.id);
    return zones.map((z) => ({ name: z.name, writable: true, note: null }));
  }

  /** A zone as Cloudflare describes it, found by name. */
  private async findZone(zone: string): Promise<Record<string, unknown>> {
    const hit = arr((await this.call("GET", `/zones?name=${encodeURIComponent(zone)}`)).result).map((z) => obj(z)).find((z) => str(z.name)?.toLowerCase() === zone);
    if (!hit) throw new DnsProviderError("not_found", `${NAME} has no zone ${zone} for this token.`);
    this.ids.set(zone, String(hit.id));
    return hit;
  }

  /** A zone's id, which Cloudflare's record routes need. */
  private async zoneId(zone: string): Promise<string> {
    return this.ids.get(zone) ?? String((await this.findZone(zone)).id);
  }

  /** The two nameservers Cloudflare gave the zone (each account gets its own pair). */
  async nameservers(zone: string): Promise<string[]> {
    return arr((await this.findZone(zone)).name_servers).flatMap((h) => { const s = str(h); return s ? [noDot(s).toLowerCase()] : []; });
  }

  async listRecords(zone: string): Promise<DnsRecord[]> {
    return (await this.pages(`/zones/${await this.zoneId(zone)}/dns_records`, 100)).map((r) => fromCloudflare(obj(r), zone));
  }

  async createRecord(zone: string, input: DnsRecordInput): Promise<DnsRecord> {
    const j = await this.call("POST", `/zones/${await this.zoneId(zone)}/dns_records`, { ...toCloudflare(input, zone), proxied: false });
    return fromCloudflare(obj(j.result), zone);
  }

  async updateRecord(zone: string, id: string, input: DnsRecordInput): Promise<DnsRecord> {
    const j = await this.call("PATCH", `/zones/${await this.zoneId(zone)}/dns_records/${encodeURIComponent(id)}`, toCloudflare(input, zone));
    return fromCloudflare(obj(j.result), zone);
  }

  async deleteRecord(zone: string, id: string): Promise<void> {
    await this.call("DELETE", `/zones/${await this.zoneId(zone)}/dns_records/${encodeURIComponent(id)}`);
  }
}

/**
 * A TXT value as Cloudflare gives it: one or more quoted strings of up to 255 bytes each (`"first part" "second part"` for a long one, a DKIM key say), which are one
 * text: joined, with `\"` and `\\` read as the character they stand for. Content that is not written that way (an old record without quotes) is taken as it is.
 */
const QUOTED = /^\s*(?:"(?:[^"\\]|\\.)*"\s*)+$/;
const txtFrom = (content: string): string => (QUOTED.test(content) ? [...content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1")).join("") : content);

export function fromCloudflare(r: Record<string, unknown>, zone: string): DnsRecord {
  const type = (str(r.type) ?? "").toUpperCase();
  const data = obj(r.data);
  let value = str(r.content) ?? "";
  let priority = num(r.priority);
  if (type === "SRV" && Object.keys(data).length > 0) { value = `${num(data.weight) ?? 0} ${num(data.port) ?? 0} ${noDot(str(data.target) ?? "")}`; priority = num(data.priority) ?? priority; }
  else if (type === "CAA" && Object.keys(data).length > 0) value = caaValue(num(data.flags) ?? 0, str(data.tag) ?? "issue", str(data.value) ?? "");
  else if (type === "TXT") value = txtFrom(value);
  else if (hostnameTypes.includes(type)) value = noDot(value);
  const ttl = num(r.ttl);
  return { id: String(r.id), name: relative(str(r.name) ?? zone, zone), type, value, ttl: ttl === 1 ? null : ttl, priority: type === "MX" || type === "SRV" ? (priority ?? 0) : null, proxied: typeof r.proxied === "boolean" ? r.proxied : null };
}

export function toCloudflare(input: DnsRecordInput, zone: string): Record<string, unknown> {
  const type = input.type.toUpperCase();
  if (input.ttl != null && input.ttl !== 1 && input.ttl < dnsMinTtl.cloudflare) throw new DnsProviderError("ttl_too_low", `${NAME} does not accept a TTL below ${dnsMinTtl.cloudflare} seconds (leave it out for automatic).`);
  const body: Record<string, unknown> = { type, name: absolute(input.name, zone), ttl: input.ttl ?? 1 };
  if (type === "SRV") {
    const s = srvParts(input.value);
    if (!s) throw new DnsProviderError("rejected", "An SRV value is `weight port target`, for example `10 5060 sip.example.com`.");
    return { ...body, data: { priority: input.priority ?? 0, weight: s.weight, port: s.port, target: s.target } };
  }
  if (type === "CAA") {
    const c = caaParts(input.value);
    if (!c) throw new DnsProviderError("rejected", 'A CAA value is `flags tag "value"`, for example `0 issue "letsencrypt.org"`.');
    return { ...body, data: { flags: c.flags, tag: c.tag, value: c.value } };
  }
  if (type === "MX") return { ...body, content: noDot(input.value), priority: input.priority ?? 10 };
  // Cloudflare's reference: TXT content "must consist of quoted character strings", and one longer than 255 bytes is split there. So the text goes as one quoted string,
  // its own quotes and backslashes escaped; a value somebody already wrote as quoted strings goes as it is, as it always did.
  if (type === "TXT") return { ...body, content: QUOTED.test(input.value) ? input.value : `"${input.value.replace(/[\\"]/g, "\\$&")}"` };
  return { ...body, content: hostnameTypes.includes(type) ? noDot(input.value) : input.value };
}
