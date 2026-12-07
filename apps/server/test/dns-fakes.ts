import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// Local stand-ins for the three DNS providers' APIs (task 12.1): each one speaks the shapes its provider documents (DigitalOcean API v2 domains, Porkbun API v3,
// Cloudflare API v4), keeps its zones in memory, and records every request so a test can look at what was sent. No test reaches the real providers.

export interface Seen { method: string; path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> | null }
export interface FakeProvider { url: string; seen: Seen[]; close(): Promise<void> }
type Reply = (status: number, body?: unknown) => void;
type Handler = (req: Seen, url: URL, reply: Reply) => void;

async function serve(handler: Handler): Promise<FakeProvider> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (c) => { raw += String(c); });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://fake");
      const s: Seen = { method: req.method ?? "GET", path: url.pathname + url.search, headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null };
      seen.push(s);
      handler(s, url, (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); });
    });
  });
  await new Promise<void>((r) => server.listen(0, process.env.CAMP_FAKE_BIND ?? "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

const paged = <T>(all: T[], url: URL): { page: number; per: number; slice: T[]; more: boolean; pages: number } => {
  const per = Number(url.searchParams.get("per_page") ?? 20);
  const page = Number(url.searchParams.get("page") ?? 1);
  return { page, per, slice: all.slice((page - 1) * per, page * per), more: page * per < all.length, pages: Math.max(1, Math.ceil(all.length / per)) };
};

// DigitalOcean --------------------------------------------------------------------------------------------------------------------------------------------

interface DoRecord { id: number; type: string; name: string; data: string; priority: number | null; port: number | null; ttl: number; weight: number | null; flags: number | null; tag: string | null }

/** A record as DigitalOcean shows it: a hostname in `data` comes back whole and without the dot it was sent with (the store keeps what was sent, for a test to look at). */
const shownDo = (r: DoRecord): DoRecord => (["CNAME", "MX", "NS", "SRV", "CAA"].includes(r.type) && r.data.length > 1 && r.data.endsWith(".") ? { ...r, data: r.data.slice(0, -1) } : r);

export async function fakeDigitalOcean(token: string, zones: Record<string, Partial<DoRecord>[]>, refuse?: (b: Partial<DoRecord>) => string | null): Promise<FakeProvider & { zones: Map<string, DoRecord[]> }> {
  let next = 1000;
  const store = new Map<string, DoRecord[]>(Object.entries(zones).map(([z, rs]) => [z, rs.map((r) => ({ id: next++, type: "A", name: "@", data: "", priority: null, port: null, ttl: 1800, weight: null, flags: null, tag: null, ...r }))]));
  const p = await serve((req, url, reply) => {
    if (req.headers.authorization !== `Bearer ${token}`) return reply(401, { id: "unauthorized", message: "Unable to authenticate you" });
    const m = /^\/v2\/domains(?:\/([^/]+)\/records(?:\/(\d+))?)?$/.exec(url.pathname);
    if (!m) return reply(404, { id: "not_found", message: "The resource you requested could not be found." });
    const [, zone, id] = m;
    if (!zone && req.method === "POST") {
      const name = String(req.body?.name ?? "");
      if (!/^[a-z0-9.-]+\.[a-z]+$/.test(name)) return reply(422, { id: "unprocessable_entity", message: "Name Only valid hostname characters are allowed." });
      if (store.has(name)) return reply(422, { id: "unprocessable_entity", message: "Name already exists" });
      // DigitalOcean gives a new zone its three NS records (and an SOA, which its record list also shows).
      store.set(name, [...[1, 2, 3].map((n) => ({ id: next++, type: "NS", name: "@", data: `ns${n}.digitalocean.com.`, priority: null, port: null, ttl: 1800, weight: null, flags: null, tag: null })),
        { id: next++, type: "SOA", name: "@", data: "1800", priority: null, port: null, ttl: 1800, weight: null, flags: null, tag: null }]);
      return reply(201, { domain: { name, ttl: 1800, zone_file: null } });
    }
    if (!zone) {
      const { slice, more } = paged([...store.keys()], url);
      return reply(200, { domains: slice.map((name) => ({ name, ttl: 1800, zone_file: "" })), links: more ? { pages: { next: "x" } } : {}, meta: { total: store.size } });
    }
    const records = store.get(zone);
    if (!records) return reply(404, { id: "not_found", message: "The resource you requested could not be found." });
    if (req.method === "GET") { const { slice, more } = paged(records, url); return reply(200, { domain_records: slice.map(shownDo), links: more ? { pages: { next: "x" } } : {}, meta: { total: records.length } }); }
    if (req.method === "POST") {
      const b = req.body as Partial<DoRecord>;
      if (!b.type || b.data === undefined) return reply(422, { id: "unprocessable_entity", message: "Data needs to be a valid record value" });
      const no = refuse?.(b);
      if (no) return reply(422, { id: "unprocessable_entity", message: no });
      const here = records.filter((r) => r.name === (b.name ?? "@"));
      if (here.length && (b.type === "CNAME" || here.some((r) => r.type === "CNAME"))) return reply(422, { id: "unprocessable_entity", message: "CNAME records cannot share a name with other records." });
      const r: DoRecord = { id: next++, priority: null, port: null, weight: null, flags: null, tag: null, ttl: 1800, name: "@", ...b } as DoRecord;
      records.push(r);
      return reply(201, { domain_record: shownDo(r) });
    }
    const at = records.findIndex((r) => String(r.id) === id);
    if (at < 0) return reply(404, { id: "not_found", message: "The resource you requested could not be found." });
    if (req.method === "PUT") { records[at] = { ...records[at]!, ...(req.body as Partial<DoRecord>) }; return reply(200, { domain_record: shownDo(records[at]!) }); }
    records.splice(at, 1);
    reply(204);
  });
  return { ...p, zones: store };
}

// Porkbun -------------------------------------------------------------------------------------------------------------------------------------------------

interface PbRecord { id: string; name: string; type: string; content: string; ttl: string; prio: string | null; notes: string }
/** `ns`: the nameservers the registry has (Porkbun's own when left out). `dnssec`: the registry's DNSSEC records, keyed by key tag. */
export interface PorkbunZone { apiAccess: boolean; records: Partial<PbRecord>[]; ns?: string[]; dnssec?: Record<string, { keyTag: string; alg: string; digestType: string; digest: string }> }
const PORKBUN_NS = ["curitiba.ns.porkbun.com", "fortaleza.ns.porkbun.com", "maceio.ns.porkbun.com", "salvador.ns.porkbun.com"];

/**
 * `accountApiAccess`: Porkbun's account-wide switch, which opens every domain to the API while listAll's apiAccess filter still names only those switched on one by one.
 * `rateLimited`: how many /dns calls on a zone are answered "too many requests" before it answers.
 * Its `ns` map is each domain's nameservers at the registry, as domain/getNs answers and domain/updateNs sets them.
 */
export async function fakePorkbun(keys: { apiKey: string; secretKey: string }, zones: Record<string, PorkbunZone>, o: { accountApiAccess?: boolean; rateLimited?: Record<string, number> } = {}): Promise<FakeProvider & { zones: Map<string, PbRecord[]>; ns: Map<string, string[]> }> {
  let next = 500;
  const store = new Map<string, PbRecord[]>(Object.entries(zones).map(([z, v]) => [z, v.records.map((r) => ({ id: String(next++), name: z, type: "A", content: "", ttl: "600", prio: "0", notes: "", ...r }))]));
  const ns = new Map(Object.entries(zones).map(([z, v]) => [z, v.ns ?? PORKBUN_NS]));
  const open = (zone: string) => zones[zone]!.apiAccess || o.accountApiAccess;
  const closed = (reply: Reply) => reply(400, { status: "ERROR", code: "API_ACCESS_DISABLED", message: "Domain is not opted in to API access." });
  const p = await serve((req, url, reply) => {
    const b = req.body ?? {};
    if (b.apikey !== keys.apiKey || b.secretapikey !== keys.secretKey) return reply(401, { status: "ERROR", code: "INVALID_API_KEYS_001", message: "Invalid API key. (001)" });
    const seg = url.pathname.split("/"); // /api/json/v3/<group>/<operation>/<zone>/<id>
    const operation = seg[5];
    const zone = decodeURIComponent(seg[6] ?? "");
    if (seg[4] === "domain" && operation === "listAll") {
      const names = [...store.keys()].filter((z) => b.apiAccess !== "yes" || zones[z]!.apiAccess);
      return reply(200, { status: "SUCCESS", domains: names.slice(Number(b.start ?? 0), Number(b.start ?? 0) + 1000).map((domain) => ({ domain, status: "ACTIVE", tld: domain.split(".").pop() })) });
    }
    if (seg[4] === "domain") {
      if (!store.has(zone)) return reply(400, { status: "ERROR", code: "DOMAIN_NOT_FOUND", message: "Domain not found in this account." });
      if (operation === "getNs") return reply(200, { status: "SUCCESS", ns: ns.get(zone) });
      if (operation !== "updateNs") return reply(404, { status: "ERROR", message: "Unknown endpoint." });
      // Porkbun's documentation: updateNs refuses a domain that is not opted in to API access, as /dns/* does.
      if (!open(zone)) return closed(reply);
      if (!Array.isArray(b.ns) || b.ns.length < 2) return reply(400, { status: "ERROR", code: "INVALID_NAMESERVERS", message: "At least two nameservers are required." });
      ns.set(zone, (b.ns as string[]).map(String));
      return reply(200, { status: "SUCCESS" });
    }
    const idArg = seg[7];
    const records = store.get(zone);
    if (!records) return reply(400, { status: "ERROR", code: "INVALID_DOMAIN", message: "Invalid domain." });
    if ((o.rateLimited?.[zone] ?? 0) > 0) { o.rateLimited![zone]!--; return reply(429, { status: "ERROR", code: "RATE_LIMIT_EXCEEDED", message: "Rate limit exceeded." }); }
    if (!open(zone)) return closed(reply);
    if (operation === "getDnssecRecords") return reply(200, { status: "SUCCESS", records: zones[zone]!.dnssec ?? [] });
    if (operation === "retrieve") return reply(200, { status: "SUCCESS", cloudflare: "disabled", records: idArg ? records.filter((r) => r.id === idArg) : records });
    if (operation === "create" || operation === "edit") {
      if (Number(b.ttl ?? 600) < 600) return reply(400, { status: "ERROR", code: "INVALID_TTL", message: "TTL must be at least 600 seconds." });
      const full = (b.name ? `${String(b.name)}.${zone}` : zone);
      if (operation === "create" && clashes(records.filter((r) => r.name === full).map((r) => r.type), String(b.type))) {
        return reply(400, { status: "ERROR", message: "This record conflicts with an existing record. A CNAME cannot coexist with any other record at the same name (RFC 1034)." });
      }
      if (operation === "create") {
        const r: PbRecord = { id: String(next++), name: full, type: String(b.type), content: String(b.content), ttl: String(b.ttl ?? 600), prio: b.prio === undefined ? null : String(b.prio), notes: "" };
        records.push(r);
        return reply(200, { status: "SUCCESS", id: Number(r.id) });
      }
      const at = records.findIndex((r) => r.id === idArg);
      if (at < 0) return reply(400, { status: "ERROR", message: "Edit error: Invalid record id." });
      records[at] = { ...records[at]!, name: full, type: String(b.type), content: String(b.content), ttl: String(b.ttl ?? records[at]!.ttl), prio: b.prio === undefined ? records[at]!.prio : String(b.prio) };
      return reply(200, { status: "SUCCESS" });
    }
    const at = records.findIndex((r) => r.id === idArg);
    if (at < 0) return reply(400, { status: "ERROR", message: "Delete error: Invalid record id." });
    records.splice(at, 1);
    reply(200, { status: "SUCCESS" });
  });
  return { ...p, zones: store, ns };
}

/** Two or more fake Porkbun accounts behind one address, as Porkbun's one API serves every account: each call goes to the account whose API key it carries. */
export async function porkbunAccounts(accounts: { apiKey: string; fake: FakeProvider }[]): Promise<FakeProvider> {
  return serve((req, _url, reply) => {
    const to = accounts.find((a) => a.apiKey === req.body?.apikey) ?? accounts[0]!;
    void fetch(to.fake.url + req.path, { method: req.method, headers: { "content-type": "application/json" }, body: JSON.stringify(req.body ?? {}) })
      .then(async (r) => { const text = await r.text(); reply(r.status, text ? JSON.parse(text) : undefined); });
  });
}

// Cloudflare ----------------------------------------------------------------------------------------------------------------------------------------------

/**
 * Porkbun's rule for a new record of `type` at a name that has `existing` types: nothing beside a CNAME, and no A, AAAA, CNAME or ALIAS beside an ALIAS (its parked domains keep an
 * ALIAS at the apex with their MX and TXT). A refused create is how a real replace of the parking record failed.
 */
const clashes = (existing: readonly string[], type: string): boolean => {
  const addressing = ["A", "AAAA", "CNAME", "ALIAS"];
  if (type === "CNAME") return existing.length > 0;
  if (existing.includes("CNAME")) return true;
  return (type === "ALIAS" && existing.some((t) => addressing.includes(t))) || (existing.includes("ALIAS") && addressing.includes(type));
};

interface CfRecord { id: string; type: string; name: string; content: string; ttl: number; proxied?: boolean; priority?: number; data?: Record<string, unknown> }

export async function fakeCloudflare(token: string, zones: Record<string, Partial<CfRecord>[]>): Promise<FakeProvider & { zones: Map<string, CfRecord[]>; ids: Map<string, string> }> {
  let next = 1;
  const ids = new Map(Object.keys(zones).map((z) => [z, `zone${next++}`]));
  const store = new Map<string, CfRecord[]>(Object.entries(zones).map(([z, rs]) => [ids.get(z)!, rs.map((r) => ({ id: `rec${next++}`, type: "A", name: z, content: "", ttl: 1, proxied: false, ...r }))]));
  const fail = (reply: Reply, status: number, code: number, message: string) => reply(status, { success: false, errors: [{ code, message }], messages: [], result: null });
  const p = await serve((req, url, reply) => {
    if (req.headers.authorization !== `Bearer ${token}`) return fail(reply, 403, 9109, "Invalid access token");
    const m = /^\/client\/v4\/zones(?:\/([^/]+)\/dns_records(?:\/([^/]+))?)?$/.exec(url.pathname);
    if (!m) return fail(reply, 404, 7003, "Could not route to the resource");
    const [, zoneId, recId] = m;
    if (!zoneId) {
      const name = url.searchParams.get("name");
      const all = [...ids].filter(([n]) => !name || n === name).map(([n, id]) => ({ id, name: n, status: "active", name_servers: ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"] }));
      const { slice, page, per, pages } = paged(all, url);
      return reply(200, { success: true, errors: [], result: slice, result_info: { page, per_page: per, total_pages: pages, total_count: all.length } });
    }
    const records = store.get(zoneId);
    if (!records) return fail(reply, 404, 1003, "Invalid or missing zone id.");
    if (req.method === "GET") { const { slice, page, per, pages } = paged(records, url); return reply(200, { success: true, errors: [], result: slice, result_info: { page, per_page: per, total_pages: pages, total_count: records.length } }); }
    const body = (req.body ?? {}) as Partial<CfRecord>;
    const shaped = (b: Partial<CfRecord>): Partial<CfRecord> => {
      const out = { ...b };
      // Cloudflare returns a TXT value as quoted strings of at most 255 bytes each: one it was sent whole and longer comes back as several.
      if (b.type === "TXT" && typeof b.content === "string") {
        const one = b.content.startsWith('"') ? b.content : `"${b.content}"`;
        out.content = one.includes('" "') ? one : (one.slice(1, -1).match(/.{1,255}/g) ?? [""]).map((s) => `"${s}"`).join(" ");
      }
      if (b.type === "SRV" && b.data) { const d = b.data; out.content = `${String(d.weight)} ${String(d.port)} ${String(d.target)}`; }
      if (b.type === "CAA" && b.data) { const d = b.data; out.content = `${String(d.flags)} ${String(d.tag)} "${String(d.value)}"`; }
      if (b.type === "MX" && b.priority !== undefined) out.priority = b.priority;
      return out;
    };
    if (req.method === "POST") {
      if (body.proxied !== false) return fail(reply, 400, 9003, "Basecamp's records are never proxied.");
      const here = records.filter((r) => r.name === body.name && ["A", "AAAA", "CNAME"].includes(r.type));
      if (here.length && ["A", "AAAA", "CNAME"].includes(String(body.type)) && (body.type === "CNAME" || here.some((r) => r.type === "CNAME"))) return fail(reply, 400, 81053, "An A, AAAA, or CNAME record with that host already exists.");
      const r = { id: `rec${next++}`, ttl: 1, ...shaped(body) } as CfRecord;
      records.push(r);
      return reply(200, { success: true, errors: [], result: r });
    }
    const at = records.findIndex((r) => r.id === recId);
    if (at < 0) return fail(reply, 404, 81044, "Record does not exist.");
    if (req.method === "PATCH") { records[at] = { ...records[at]!, ...shaped(body) }; return reply(200, { success: true, errors: [], result: records[at] }); }
    records.splice(at, 1);
    reply(200, { success: true, errors: [], result: { id: recId } });
  });
  return { ...p, zones: store, ids };
}
