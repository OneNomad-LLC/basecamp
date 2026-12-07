import { dnsMinTtl } from "@onenomad/schema/entities/dns";
import { setTimeout as sleep } from "node:timers/promises";
import { arr, callProvider, DnsProviderError, hostnameTypes, noDot, num, obj, refusal, relative, srvParts, str, type DnsAdapter, type DnsAdapterOptions, type DnsRecord, type DnsRecordInput, type DnsZoneInfo } from "./adapter.ts";

// Porkbun API v3 (https://porkbun.com/api/json/v3/documentation). Every call is a POST whose JSON body carries `apikey` and `secretapikey`. A record's name comes
// back fully qualified, a TTL and a priority come back as text, and the lowest TTL is 600 seconds. A domain can be used through the API only when API access is
// switched on for it at Porkbun, one domain at a time or for the whole account. `listAll`'s `apiAccess` filter names only the domains switched on one by one,
// so a domain it leaves out is asked directly: Porkbun refuses every /dns call on a domain that is not open. Porkbun limits how fast an account may call, so
// those domains are asked one at a time, and a "too many requests" is tried once more after a pause.
// As the registrar it also reads and sets a domain's nameservers (domain/getNs, domain/updateNs, which wants an `ns` list) and reads the DNSSEC records the
// registry has (dns/getDnssecRecords, an object keyed by key tag). The registry treats nameservers as a set and may return them in any order.

const NAME = "Porkbun";
/** Porkbun's own nameservers, as its API documentation names them. */
export const PORKBUN_NAMESERVERS = ["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com", "maceio.ns.porkbun.com", "salvador.ns.porkbun.com"];
const CHUNK = 1000;
/** The most domains read from one account: a guard against a provider that never says it is done. */
const MAX_DOMAINS = 100_000;
const ACCESS_OFF = "API access is off for this domain at Porkbun. Open the domain's Details there and switch on API Access (or switch it on for every domain in Porkbun's account settings), then check the connection again.";
/** The pause before asking again about a domain after Porkbun said "too many requests". */
const RATE_LIMIT_WAIT_MS = 2000;

export class PorkbunAdapter implements DnsAdapter {
  private readonly base: string;
  private readonly secrets: string[];
  private readonly apiKey: string;
  private readonly secretKey: string;
  private readonly o: DnsAdapterOptions;
  constructor(apiKey: string, secretKey: string, o: DnsAdapterOptions = {}) {
    this.apiKey = apiKey;
    this.secretKey = secretKey;
    this.o = o;
    this.base = o.baseUrl ?? "https://api.porkbun.com";
    this.secrets = [apiKey, secretKey];
  }

  private async call(path: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const { status, json } = await callProvider(NAME, this.base, { method: "POST", path: `/api/json/v3${path}`, headers: {}, body: { apikey: this.apiKey, secretapikey: this.secretKey, ...body } }, this.secrets, this.o);
    const j = obj(json);
    if (status >= 200 && status < 300 && j.status !== "ERROR") return j;
    throw this.fail(status, j);
  }

  private fail(status: number, j: Record<string, unknown>): DnsProviderError {
    const message = str(j.message) ?? "";
    const code = str(j.code) ?? "";
    if (code === "RATE_LIMIT_EXCEEDED") return refusal(NAME, 429, message, this.secrets);
    if (code === "API_ACCESS_DISABLED" || (/opted in|api access/i.test(message) && !/key/i.test(message))) return new DnsProviderError("api_access_off", ACCESS_OFF);
    if (["INVALID_API_KEYS_001", "INVALID_TOKEN", "API_KEY_REQUIRED", "INVALID_USER"].includes(code)) return refusal(NAME, 401, message, this.secrets);
    if (["IP_NOT_ALLOWED", "DOMAIN_NOT_ALLOWED"].includes(code)) return refusal(NAME, 403, message, this.secrets);
    return refusal(NAME, status >= 400 ? status : 400, message, this.secrets);
  }

  private async domains(extra: Record<string, unknown>): Promise<string[]> {
    const names: string[] = [];
    for (let start = 0; start < MAX_DOMAINS; start += CHUNK) {
      const page = arr((await this.call("/domain/listAll", { start, ...extra })).domains);
      for (const d of page) { const n = str(obj(d).domain); if (n) names.push(n.toLowerCase()); }
      if (page.length < CHUNK) break;
    }
    return names;
  }

  async listZones(): Promise<DnsZoneInfo[]> {
    const open = new Set(await this.domains({ apiAccess: "yes" }));
    const zones: DnsZoneInfo[] = [];
    for (const name of await this.domains({})) zones.push(open.has(name) ? { name, writable: true, note: null } : await this.probe(name));
    return zones;
  }

  /** A call that one domain at a time makes: a "too many requests" is tried once more after a pause. */
  private async patient(path: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    try { return await this.call(path, body); } catch (e) {
      if (!(e instanceof DnsProviderError) || e.reason !== "rate_limited") throw e;
      await sleep(this.o.rateLimitWaitMs ?? RATE_LIMIT_WAIT_MS);
      return this.call(path, body);
    }
  }

  /** Whether the API may use a domain listAll's filter left out: the account-wide switch opens it without listAll saying so. */
  private async probe(name: string): Promise<DnsZoneInfo> {
    try {
      await this.patient(`/dns/retrieve/${encodeURIComponent(name)}`);
      return { name, writable: true, note: null };
    } catch (e) {
      if (!(e instanceof DnsProviderError) || e.reason === "bad_credentials") throw e;
      if (e.reason === "api_access_off") return { name, writable: false, note: ACCESS_OFF };
      return { name, writable: false, note: `Porkbun did not say whether the API can change this domain (${e.message}). Check the connection again.` };
    }
  }

  nameservers(): Promise<string[]> { return Promise.resolve([...PORKBUN_NAMESERVERS]); }

  async getNameservers(domain: string): Promise<string[]> {
    return arr((await this.patient(`/domain/getNs/${encodeURIComponent(domain)}`)).ns).flatMap((h) => { const s = str(h); return s ? [noDot(s).toLowerCase()] : []; });
  }

  async setNameservers(domain: string, nameservers: readonly string[]): Promise<void> {
    await this.patient(`/domain/updateNs/${encodeURIComponent(domain)}`, { ns: [...nameservers] });
  }

  async dnssecRecords(domain: string): Promise<number> {
    const records = (await this.patient(`/dns/getDnssecRecords/${encodeURIComponent(domain)}`)).records;
    return Array.isArray(records) ? records.length : Object.keys(obj(records)).length; // none can come back as [] rather than {}
  }

  async listRecords(zone: string): Promise<DnsRecord[]> {
    return arr((await this.call(`/dns/retrieve/${encodeURIComponent(zone)}`)).records).map((r) => fromPorkbun(obj(r), zone));
  }

  private async one(zone: string, id: string): Promise<DnsRecord> {
    const r = arr((await this.call(`/dns/retrieve/${encodeURIComponent(zone)}/${encodeURIComponent(id)}`)).records)[0];
    if (!r) throw new DnsProviderError("not_found", `${NAME} has no record ${id} in ${zone}.`);
    return fromPorkbun(obj(r), zone);
  }

  async createRecord(zone: string, input: DnsRecordInput): Promise<DnsRecord> {
    const j = await this.call(`/dns/create/${encodeURIComponent(zone)}`, toPorkbun(input));
    return this.one(zone, String(j.id));
  }

  async updateRecord(zone: string, id: string, input: DnsRecordInput): Promise<DnsRecord> {
    await this.call(`/dns/edit/${encodeURIComponent(zone)}/${encodeURIComponent(id)}`, toPorkbun(input));
    return this.one(zone, id);
  }

  async deleteRecord(zone: string, id: string): Promise<void> {
    await this.call(`/dns/delete/${encodeURIComponent(zone)}/${encodeURIComponent(id)}`);
  }
}

export function fromPorkbun(r: Record<string, unknown>, zone: string): DnsRecord {
  const type = (str(r.type) ?? "").toUpperCase();
  let value = str(r.content) ?? "";
  if (hostnameTypes.includes(type)) value = noDot(value);
  else if (type === "SRV") { const s = srvParts(value); if (s) value = `${s.weight} ${s.port} ${s.target}`; }
  return { id: String(r.id), name: relative(str(r.name) ?? zone, zone), type, value, ttl: num(r.ttl), priority: type === "MX" || type === "SRV" ? (num(r.prio) ?? 0) : null, proxied: null };
}

export function toPorkbun(input: DnsRecordInput): Record<string, unknown> {
  if (input.ttl != null && input.ttl < dnsMinTtl.porkbun) throw new DnsProviderError("ttl_too_low", `${NAME} does not accept a TTL below ${dnsMinTtl.porkbun} seconds (10 minutes).`);
  const type = input.type.toUpperCase();
  return { name: input.name === "@" ? "" : input.name, type, content: hostnameTypes.includes(type) ? noDot(input.value) : input.value, ...(input.ttl != null && { ttl: input.ttl }), ...(input.priority != null && { prio: input.priority }) };
}
