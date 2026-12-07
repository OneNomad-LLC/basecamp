import { dnsMinTtl } from "@onenomad/schema/entities/dns";
import { absolute, arr, callProvider, MAX_RECORD_PAGES, caaParts, caaValue, DnsProviderError, hostnameTypes, noDot, num, obj, refusal, relative, srvParts, str, type DnsAdapter, type DnsAdapterOptions, type DnsRecord, type DnsRecordInput, type DnsZoneInfo } from "./adapter.ts";

// DigitalOcean API v2, domains (https://docs.digitalocean.com/reference/api/digitalocean/#tag/Domains and Domain Records). Bearer token. A record's name is
// relative (`@` for the apex), a hostname in `data` comes back whole and without a trailing dot (`@` for the zone itself) and is sent with one, and an SRV record has
// its priority, weight and port beside `data`.

const NAME = "DigitalOcean";
const PAGE = 200;
/** DigitalOcean serves every zone from the same three. */
export const DIGITALOCEAN_NAMESERVERS = ["ns1.digitalocean.com", "ns2.digitalocean.com", "ns3.digitalocean.com"];
// Unlike the other providers, DigitalOcean also wants an SRV target as a hostname with the dot.
const hostTypes = [...hostnameTypes, "SRV"];

export class DigitalOceanAdapter implements DnsAdapter {
  private readonly base: string;
  private readonly token: string;
  private readonly o: DnsAdapterOptions;
  constructor(token: string, o: DnsAdapterOptions = {}) { this.token = token; this.o = o; this.base = o.baseUrl ?? "https://api.digitalocean.com"; }

  private async call(method: string, path: string, body?: unknown): Promise<unknown> {
    const { status, json } = await callProvider(NAME, this.base, { method, path, headers: { authorization: `Bearer ${this.token}` }, ...(body === undefined ? {} : { body }) }, [this.token], this.o);
    if (status >= 200 && status < 300) return json;
    throw refusal(NAME, status, str(obj(json).message) ?? "", [this.token]);
  }

  private async pages(path: string, key: string): Promise<unknown[]> {
    const all: unknown[] = [];
    for (let page = 1; page < MAX_RECORD_PAGES; page++) {
      const json = obj(await this.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`));
      all.push(...arr(json[key]));
      if (!obj(obj(json.links).pages).next) break;
    }
    return all;
  }

  async listZones(): Promise<DnsZoneInfo[]> {
    return (await this.pages("/v2/domains", "domains")).flatMap((d) => { const name = str(obj(d).name); return name ? [{ name: name.toLowerCase(), writable: true, note: null }] : []; });
  }

  async listRecords(zone: string): Promise<DnsRecord[]> {
    return (await this.pages(`/v2/domains/${encodeURIComponent(zone)}/records`, "domain_records")).map((r) => fromDo(obj(r), zone));
  }

  async createRecord(zone: string, input: DnsRecordInput): Promise<DnsRecord> {
    const json = obj(await this.call("POST", `/v2/domains/${encodeURIComponent(zone)}/records`, toDo(input)));
    return fromDo(obj(json.domain_record), zone);
  }

  async updateRecord(zone: string, id: string, input: DnsRecordInput): Promise<DnsRecord> {
    const json = obj(await this.call("PUT", `/v2/domains/${encodeURIComponent(zone)}/records/${encodeURIComponent(id)}`, toDo(input)));
    return fromDo(obj(json.domain_record), zone);
  }

  async deleteRecord(zone: string, id: string): Promise<void> {
    await this.call("DELETE", `/v2/domains/${encodeURIComponent(zone)}/records/${encodeURIComponent(id)}`);
  }

  nameservers(): Promise<string[]> { return Promise.resolve([...DIGITALOCEAN_NAMESERVERS]); }

  /** `POST /v2/domains` with only a name: DigitalOcean adds the zone's SOA and its three NS records, and no address record. */
  async createZone(name: string): Promise<void> {
    await this.call("POST", "/v2/domains", { name });
  }
}

/** A hostname DigitalOcean gave: `@` is the zone, anything else is the whole name, which it shows without the dot (its reference has an NS record's data as `ns1.digitalocean.com`). */
const hostFrom = (data: string, zone: string): string => (data === "@" ? zone : noDot(data));

export function fromDo(r: Record<string, unknown>, zone: string): DnsRecord {
  const type = (str(r.type) ?? "").toUpperCase();
  const data = str(r.data) ?? "";
  const priority = num(r.priority);
  let value = data;
  if (type === "SRV") value = `${num(r.weight) ?? 0} ${num(r.port) ?? 0} ${hostFrom(data, zone)}`;
  else if (type === "CAA") value = caaValue(num(r.flags) ?? 0, str(r.tag) ?? "issue", data);
  else if (hostTypes.includes(type)) value = hostFrom(data, zone);
  return { id: String(r.id), name: relative(absolute(str(r.name) ?? "@", zone), zone), type, value, ttl: num(r.ttl), priority: type === "MX" || type === "SRV" ? priority : null, proxied: null };
}

export function toDo(input: DnsRecordInput): Record<string, unknown> {
  const type = input.type.toUpperCase();
  if (input.ttl != null && input.ttl < dnsMinTtl.digitalocean) throw new DnsProviderError("ttl_too_low", `${NAME} does not accept a TTL below ${dnsMinTtl.digitalocean} seconds.`);
  const body: Record<string, unknown> = { type, name: input.name === "" ? "@" : input.name, ...(input.ttl != null && { ttl: input.ttl }) };
  if (type === "SRV") {
    const s = srvParts(input.value);
    if (!s) throw new DnsProviderError("rejected", "An SRV value is `weight port target`, for example `10 5060 sip.example.com`.");
    return { ...body, data: `${s.target}.`, priority: input.priority ?? 0, weight: s.weight, port: s.port };
  }
  if (type === "CAA") {
    const c = caaParts(input.value);
    if (!c) throw new DnsProviderError("rejected", 'A CAA value is `flags tag "value"`, for example `0 issue "letsencrypt.org"`.');
    // The authority of an `issue` or `issuewild` is a hostname, sent with the dot like every other; what is not one (an `iodef` address, `;`) goes as written.
    return { ...body, data: /^[\w.-]+$/.test(c.value) ? `${noDot(c.value)}.` : c.value, flags: c.flags, tag: c.tag };
  }
  if (type === "MX") return { ...body, data: `${noDot(input.value)}.`, priority: input.priority ?? 10 };
  if (hostTypes.includes(type)) return { ...body, data: `${noDot(input.value)}.` };
  return { ...body, data: input.value };
}
