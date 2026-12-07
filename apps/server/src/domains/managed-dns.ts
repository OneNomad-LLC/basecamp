import { and, eq, inArray } from "drizzle-orm";
import { dnsProviderLabel } from "@onenomad/schema/entities/dns";
import { isWildcard, type DomainDns, type DomainDnsCheck, type DomainDnsCheckItem, type DomainDnsOutcome, type DomainDnsRemoval } from "@onenomad/schema/entities/domain";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routeAuditAction, recordAudit } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { dnsConnection, domainDnsRecord } from "../db/schema.ts";
import { absolute, DnsProviderError, noDot, relative, type DnsAdapter, type DnsRecord as ProviderRecord } from "../dns/adapter.ts";
import { adapterFor, reachZones, readCredentials, UnreadableCredentialsError } from "../dns/index.ts";
import type { Resolver } from "./dns.ts";
import type { Config } from "../http/deps.ts";
import { logError, type Logger } from "../logger.ts";

// Domains that get their own DNS records (task 12.3). When a domain's zone is one a DNS connection holds, adding the domain also makes its record at the provider (A to this server;
// the server has no IPv6 address on record, so no AAAA), Basecamp remembers which records it made (domain_dns_record), and removing the domain removes those and never others.
//
// The order, so a provider's refusal never leaves a domain half added: the domain is added and committed first, then its records are tried one at a time. A failure stops the
// records and comes back as `warning` on a successful add; the domain stays and keeps its "create this record" instructions. Removing goes the other way: the domain is removed
// first (it is the caller's point, and a proxy that cannot be reached fails before anything at the provider is touched), then the records; a failure there leaves them with a note.

type Conn = typeof dnsConnection.$inferSelect;
type Remembered = typeof domainDnsRecord.$inferSelect;

export interface Managed { conn: Conn; zone: string }
export interface Env { db: Db; key: Buffer; config: Pick<Config, "dnsApiUrls">; by: Principal; ip: string | null; log?: Logger | undefined; resolver?: Resolver | undefined }
type ReadEnv = Pick<Env, "db" | "key" | "config" | "log" | "resolver">;

/** The record a domain needs: its name in the zone and where it is whole. */
export interface Want { host: string; name: string; type: "A"; value: string }
/** What the zone holds at a wanted name that matters: `exact` is the record already right, `found` is every other A, AAAA, CNAME or ALIAS there. */
export interface Item { want: Want; exact: boolean; found: ProviderRecord[] }

/** The writable zone that holds the name and whose provider answers for it, the longest match (a zone of its own for a sub-domain beats the parent's). A wildcard is in the zone of the name under its star. */
export function managedZone(conns: readonly Conn[], hostname: string): Managed | null {
  const base = isWildcard(hostname) ? hostname.slice(2) : hostname;
  let best: Managed | null = null;
  for (const conn of conns) {
    for (const z of conn.zones) {
      if (z.writable && !z.servedElsewhere && (base === z.name || base.endsWith(`.${z.name}`)) && (!best || z.name.length > best.zone.length)) best = { conn, zone: z.name };
    }
  }
  return best;
}

/** The zone-relative name of a domain: `@`, `www`, `shop.eu`, and `*` or `*.eu` for a wildcard. */
export const nameIn = (hostname: string, zone: string): string =>
  isWildcard(hostname) ? (hostname.slice(2) === zone ? "*" : `*.${relative(hostname.slice(2), zone)}`) : relative(hostname, zone);

const shown = (w: Want) => ({ name: w.host, type: w.type, value: w.value });
const text = (r: Pick<ProviderRecord, "type" | "value">) => `${r.type} ${r.value}`;

export const connectionsOf = (db: Db, organisationId: string): Promise<Conn[]> => db.select().from(dnsConnection).where(eq(dnsConnection.organisationId, organisationId));

/** How old the stored zone list may be before a name it does not hold makes Basecamp ask the providers again. */
export const ZONES_FRESH_MS = 60_000;

/**
 * The connections, with their zones read again from the providers when one of `hostnames` is in no zone Basecamp may change and the list is older than ZONES_FRESH_MS: a zone added at
 * the provider after it was connected, or one whose nameservers moved there since, is then found. A provider that cannot be asked keeps its stored list and gets `lastError`.
 */
export async function freshConnections(env: ReadEnv, organisationId: string, hostnames: readonly string[], now = new Date()): Promise<Conn[]> {
  const conns = await connectionsOf(env.db, organisationId);
  const stale = conns.filter((c) => !c.zonesCheckedAt || now.getTime() - c.zonesCheckedAt.getTime() > ZONES_FRESH_MS);
  if (!stale.length || hostnames.every((h) => managedZone(conns, h))) return conns;
  await Promise.all(stale.map(async (c) => {
    let reached: { zones: Conn["zones"]; error: string | null };
    try { reached = await reachZones(readCredentials(c.credentials, env.key), env); }
    catch (e) {
      if (!(e instanceof UnreadableCredentialsError)) throw e;
      reached = { zones: [], error: e.message };
    }
    await env.db.update(dnsConnection).set({ lastError: reached.error, ...(reached.error === null ? { zones: reached.zones, zonesCheckedAt: now } : {}) }).where(eq(dnsConnection.id, c.id));
  }));
  return connectionsOf(env.db, organisationId);
}

/** The zone that holds a name at any connection, changeable or not (a provider that does not answer for it, a zone the token may only read): to say why a name is not managed. */
function heldZone(conns: readonly Conn[], hostname: string): { conn: Conn; zone: Conn["zones"][number] } | null {
  const base = isWildcard(hostname) ? hostname.slice(2) : hostname;
  let best: { conn: Conn; zone: Conn["zones"][number] } | null = null;
  for (const conn of conns) for (const z of conn.zones) if ((base === z.name || base.endsWith(`.${z.name}`)) && (!best || z.name.length > best.zone.name.length)) best = { conn, zone: z };
  return best;
}

/** For each domain whose zone is managed: the zone, the provider and how many records Basecamp made for it. Domains outside a managed zone are not in the map. */
export async function dnsViews(db: Db, organisationId: string, domains: readonly { id: string; hostname: string }[]): Promise<Map<string, DomainDns>> {
  const out = new Map<string, DomainDns>();
  if (domains.length === 0) return out;
  const conns = await connectionsOf(db, organisationId);
  if (conns.length === 0) return out;
  const made = await db.select({ domainId: domainDnsRecord.domainId }).from(domainDnsRecord).where(inArray(domainDnsRecord.domainId, domains.map((d) => d.id)));
  for (const d of domains) {
    const m = managedZone(conns, d.hostname);
    if (m) out.set(d.id, { zone: m.zone, provider: m.conn.provider as DomainDns["provider"], connection: m.conn.name, records: made.filter((r) => r.domainId === d.id).length });
  }
  return out;
}

/** The types that say where a name goes. An ALIAS (Porkbun's, at a parked domain's apex) counts: the provider refuses an A record beside it, as beside a CNAME. */
const ADDRESSING = new Set(["A", "AAAA", "CNAME", "ALIAS"]);
/** Types that allow no other record at their name: these are deleted before the new record is made, not after. */
const EXCLUSIVE = new Set(["CNAME", "ALIAS"]);
/** Where Porkbun points a domain it parks (and one it forwards): the ALIAS at the apex and the wildcard CNAME of a new domain. */
const PORKBUN_PARKING = new Set(["uixie.porkbun.com", "pixie.porkbun.com"]);
/** Porkbun's own parking or forwarding record. Adding the domain here means leaving it, so it is replaced without asking; any other record at the name is the person's to give up. */
export const parked = (r: Pick<ProviderRecord, "type" | "value">): boolean => EXCLUSIVE.has(r.type) && PORKBUN_PARKING.has(noDot(r.value).toLowerCase());
/** The records at a name that need the person's say before they are replaced. */
const theirs = (found: readonly ProviderRecord[]): ProviderRecord[] => found.filter((f) => !parked(f));

/** What the zone holds, set against what the domains need. Pure. */
export function planRecords(wants: readonly Want[], existing: readonly ProviderRecord[]): Item[] {
  return wants.map((want) => {
    const here = existing.filter((r) => r.name === want.name && ADDRESSING.has(r.type));
    const exact = here.find((r) => r.type === "A" && r.value === want.value);
    return { want, exact: !!exact, found: here.filter((r) => r !== exact) };
  });
}

/** One zone's part of an add: the zone, its provider's adapter, and what is to be done there; or, when the zone could not be read, no records and the `error` that says why. */
export type ZonePlan = { m: Managed; adapter: DnsAdapter; items: Item[]; error: null } | { m: Managed; adapter: null; items: []; error: string };

const adapterOf = (m: Managed, env: Pick<Env, "key" | "config">): DnsAdapter => {
  const credentials = readCredentials(m.conn.credentials, env.key);
  return adapterFor(credentials, { baseUrl: env.config.dnsApiUrls?.[credentials.provider] });
};

/** The records the names need, planned zone by zone; a name no managed zone holds has no plan. A zone that cannot be read is planned with its `error`, not thrown: the domain is added anyway. */
export async function planZones(env: ReadEnv, organisationId: string, hostnames: readonly string[], serverIp: string, known?: readonly Conn[]): Promise<ZonePlan[]> {
  const conns = known ?? await freshConnections(env, organisationId, hostnames);
  const by = new Map<string, { m: Managed; wants: Want[] }>();
  for (const host of hostnames) {
    const m = managedZone(conns, host);
    if (!m) continue;
    const g = by.get(`${m.conn.id}/${m.zone}`) ?? { m, wants: [] };
    g.wants.push({ host, name: nameIn(host, m.zone), type: "A", value: serverIp });
    by.set(`${m.conn.id}/${m.zone}`, g);
  }
  const plans: ZonePlan[] = [];
  for (const { m, wants } of by.values()) {
    try {
      const adapter = adapterOf(m, env);
      plans.push({ m, adapter, items: planRecords(wants, await adapter.listRecords(m.zone)), error: null });
    } catch (e) { plans.push({ m, adapter: null, items: [], error: warningOf(e, env.log) }); }
  }
  return plans;
}

export const warningOf = (e: unknown, log: Logger | undefined): string => {
  if (e instanceof DnsProviderError) return `The DNS records were not all made: ${e.message} The domain is added; create the records it shows by hand, or add them on the DNS page.`;
  if (e instanceof UnreadableCredentialsError) {
    if (log) logError(log, e.cause, "domain dns credentials");
    return `The DNS records could not be made: ${e.message} The domain is added; create the records it shows by hand.`;
  }
  if (log) logError(log, e, "domain dns records");
  return "The DNS records could not be made. The domain is added; create the records it shows by hand, or add them on the DNS page.";
};

const audit = (env: Env, action: "dnsRecordsAdd" | "dnsRecordsRemove", m: Managed, detail: Record<string, unknown>) =>
  recordAudit(env.db, { by: env.by, action: routeAuditAction[action]!, target: { type: "dns_zone", id: m.zone }, organisationId: env.by.organisationId, ip: env.ip, detail: { zone: m.zone, provider: m.conn.provider, connection: m.conn.name, ...detail } });

/** What a list of plans covers, each name once: the zones, or the providers. */
const distinct = (xs: readonly string[]): string => [...new Set(xs)].join(", ");

/**
 * Makes the planned records, remembering each for its domain (`ids`: hostname to domain id). A name that already has others is left and reported unless `replace` (Porkbun's
 * parking records are replaced either way). A failure stops the
 * records and is the outcome's `warning`. The order keeps a name from being left bare where it can: the new record is made and remembered first, and only then are the ones it
 * replaces deleted (each an audit event), so a refused create leaves the old records where they were. A CNAME or ALIAS cannot have a record beside it, so it is deleted first; if the
 * new record is then refused, it is made again.
 */
export async function createRecords(env: Env, plans: readonly ZonePlan[], replace: boolean, ids: ReadonlyMap<string, string>): Promise<DomainDnsOutcome> {
  const out: DomainDnsOutcome = { zone: distinct(plans.map((p) => p.m.zone)), provider: distinct(plans.map((p) => p.m.conn.provider)), created: [], kept: [], replaced: [], conflicts: [], warning: null };
  try {
    for (const plan of plans) {
      if (plan.error !== null) { out.warning = plan.error; continue; }
      const { m, adapter, items } = plan;
      for (const { want, exact, found } of items) {
        const rec = shown(want);
        if (theirs(found).length && !replace) { out.conflicts.push({ ...rec, found: found.map(text) }); continue; }
        const gone = async (fs: readonly ProviderRecord[]) => {
          for (const f of fs) await audit(env, "dnsRecordsRemove", m, { recordId: f.id, record: { name: f.name, type: f.type, value: f.value }, domain: want.host, replacedBy: text(want) });
        };
        // A CNAME or ALIAS allows no record beside it: it goes first, and is audited only once the new record stands (or once it could not be put back).
        const first = exact ? [] : found.filter((f) => EXCLUSIVE.has(f.type));
        const removed: ProviderRecord[] = [];
        for (const f of first) {
          try { await adapter.deleteRecord(m.zone, f.id); }
          catch (e) {
            if (!(e instanceof DnsProviderError) && env.log) logError(env.log, e, "domain dns record replacing");
            const back = await putBack(adapter, m, want, removed);
            await gone(back.lost);
            out.warning = `${text(want)} was not made for ${want.host}: the ${text(f)} there has to go first, and it was not deleted${e instanceof DnsProviderError ? `: ${e.message}` : "."}${back.message ? ` ${back.message}` : ""}`;
            return out;
          }
          removed.push(f);
        }
        if (exact) out.kept.push(rec);
        else {
          let made: ProviderRecord;
          try { made = await adapter.createRecord(m.zone, { name: want.name, type: want.type, value: want.value, ttl: null }); }
          catch (e) {
            if (!removed.length) throw e;
            if (!(e instanceof DnsProviderError) && env.log) logError(env.log, e, "domain dns record replacing");
            const back = await putBack(adapter, m, want, removed);
            await gone(back.lost);
            out.warning = `${text(want)} was not made for ${want.host}${e instanceof DnsProviderError ? `: ${e.message}` : "."} ${back.message}`;
            return out;
          }
          try {
            await env.db.insert(domainDnsRecord).values({ id: newId(idPrefixes.domainDnsRecord), organisationId: env.by.organisationId, domainId: ids.get(want.host)!, connectionId: m.conn.id, zone: m.zone, providerRecordId: made.id, name: want.name, type: want.type, value: want.value });
          } catch (e) {
            if (env.log) logError(env.log, e, "domain dns record remembering");
            const after = await unmade(adapter, m, want, made, removed);
            await gone(after.lost);
            out.warning = after.message;
            return out;
          }
          await gone(removed);
          await audit(env, "dnsRecordsAdd", m, { recordId: made.id, record: { name: want.name, type: want.type, value: want.value, ttl: null, priority: null }, domain: want.host });
          out.created.push(rec);
        }
        for (const f of found.filter((x) => !removed.includes(x))) {
          try { await adapter.deleteRecord(m.zone, f.id); }
          catch (e) {
            out.warning = `${want.host} has ${text(want)} now, but the record it was to replace, ${text(f)}, was not deleted${e instanceof DnsProviderError ? `: ${e.message}` : ""}. Delete it by hand at ${dnsProviderLabel(m.conn.provider)}.`;
            if (!(e instanceof DnsProviderError) && env.log) logError(env.log, e, "domain dns record replacing");
            return out;
          }
          await gone([f]);
        }
        if (!exact && found.length) out.replaced.push({ ...rec, was: found.map(text) });
      }
    }
  } catch (e) { out.warning = warningOf(e, env.log); }
  return out;
}

/** The CNAME or ALIAS a new record was to replace was deleted, and the new record was not made: the deleted ones are made again, so the name keeps an address. */
async function putBack(adapter: DnsAdapter, m: Managed, want: Want, removed: readonly ProviderRecord[]): Promise<{ message: string; lost: ProviderRecord[] }> {
  if (!removed.length) return { message: "", lost: [] };
  const lost: ProviderRecord[] = [];
  for (const f of removed) {
    try { await adapter.createRecord(m.zone, { name: f.name, type: f.type, value: f.value, ttl: f.ttl, priority: f.priority }); }
    catch { lost.push(f); }
  }
  return {
    lost,
    message: lost.length
      ? `The ${lost.map(text).join(" and ")} it replaced was deleted and could not be made again, so ${want.host} has no address now: create its record by hand at ${dnsProviderLabel(m.conn.provider)}.`
      : `The ${removed.map(text).join(" and ")} it was to replace was put back, so ${want.host} answers as before.`,
  };
}

/**
 * A record was made at the provider and Basecamp could not remember it. It is deleted again so no record is left that nothing would remove, and a CNAME or ALIAS it replaced is put
 * back; when the delete fails, the record stays as the name's address and the warning names it. `lost`: the replaced records that are gone for good.
 */
async function unmade(adapter: DnsAdapter, m: Managed, want: Want, made: ProviderRecord, removed: readonly ProviderRecord[]): Promise<{ message: string; lost: ProviderRecord[] }> {
  const lead = `The record ${text(want)} for ${want.host} was made at ${dnsProviderLabel(m.conn.provider)}, but Basecamp could not remember it`;
  try { await adapter.deleteRecord(m.zone, made.id); }
  catch { return { message: `${lead}, and it could not be deleted again. It is still there (record id ${made.id} in ${m.zone}): delete it by hand, or keep it as the domain's record.`, lost: [...removed] }; }
  const back = await putBack(adapter, m, want, removed);
  return { message: `${lead}, so it was deleted again.${back.message ? ` ${back.message}` : ""} The domain is added; create the record by hand.`, lost: back.lost };
}

/** Where each name stands at the connected providers: the record it needs, what is at the name now, and whether Basecamp can make it. Reads only. */
export async function checkNames(env: ReadEnv, organisationId: string, hostnames: readonly string[], serverIp: string, now = new Date()): Promise<DomainDnsCheck> {
  const conns = await freshConnections(env, organisationId, hostnames, now);
  const plans = await planZones(env, organisationId, hostnames, serverIp, conns);
  const checked = conns.map((c) => c.zonesCheckedAt?.getTime() ?? 0);
  const items = hostnames.map((host): DomainDnsCheckItem => {
    const record = { name: host, type: "A", value: serverIp };
    const m = managedZone(conns, host);
    const plan = m && plans.find((p) => p.m.conn.id === m.conn.id && p.m.zone === m.zone);
    if (!plan) {
      const held = heldZone(conns, host);
      const note = !conns.length ? "No DNS provider is connected: create the record at your DNS provider."
        : held ? held.zone.note ?? `${held.zone.name} is at ${dnsProviderLabel(held.conn.provider)}, but Basecamp may not change it.`
        : `None of the connected DNS providers holds this name's zone: create the record where its DNS is served.`;
      return { hostname: host, state: "unmanaged", zone: held?.zone.name ?? null, provider: (held?.conn.provider ?? null) as DomainDnsCheckItem["provider"], connection: held?.conn.name ?? null, record, found: [], note };
    }
    const at = { zone: plan.m.zone, provider: plan.m.conn.provider as DomainDnsCheckItem["provider"], connection: plan.m.conn.name };
    if (plan.error !== null) return { hostname: host, state: "unreadable", ...at, record, found: [], note: plan.error };
    const item = plan.items.find((i) => i.want.host === host)!;
    const found = item.found.map(text);
    const parking = item.found.filter(parked);
    const note = parking.length && !theirs(item.found).length ? `${parking.map(text).join(" and ")} is ${dnsProviderLabel(plan.m.conn.provider)}'s parking page: it is replaced without asking.` : null;
    return { hostname: host, state: theirs(item.found).length ? "conflict" : item.exact ? "right" : "missing", ...at, record, found, note };
  });
  return { items, checkedAt: new Date(Math.max(0, ...checked) || now.getTime()).toISOString() };
}

/** What an add would do at the providers, in words for a dry run. */
export function describeAdd(plans: readonly ZonePlan[], replace: boolean): { wouldDo: { action: string; target: string; detail?: Record<string, string> }[]; warnings: string[] } {
  const wouldDo: { action: string; target: string; detail?: Record<string, string> }[] = [];
  const warnings: string[] = [];
  for (const { m, items, error } of plans) {
    if (error) warnings.push(error);
    for (const { want, exact, found } of items) {
      const at = `${dnsProviderLabel(m.conn.provider)} ${m.zone}`;
      if (theirs(found).length && !replace) warnings.push(`${want.host} already has ${found.map(text).join(", ")} at ${at}: the record ${text(want)} would not be made. Replace what is there (replaceDnsRecord) to make it.`);
      else {
        for (const f of found) wouldDo.push({ action: "delete DNS record", target: want.host, detail: { zone: m.zone, record: text(f) } });
        const first = exact ? [] : found.filter((f) => EXCLUSIVE.has(f.type));
        if (first.length) warnings.push(`${want.host}'s ${first.map(text).join(" and ")} allows no record beside it, so it is deleted before ${text(want)} is made: the name has no address for a moment, and if the new record is refused it is put back.`);
        if (exact) warnings.push(`${want.host} already has ${text(want)} at ${at}: it is kept, and removing the domain will not remove it.`);
        else wouldDo.push({ action: "create DNS record", target: want.host, detail: { zone: m.zone, provider: m.conn.provider, record: text(want) } });
      }
    }
  }
  return { wouldDo, warnings };
}

/** The records Basecamp made for a domain. */
export const rememberedFor = (db: Db, domainId: string): Promise<Remembered[]> => db.select().from(domainDnsRecord).where(eq(domainDnsRecord.domainId, domainId));

/** What removing a domain leaves when its records are not touched (the caller may not change DNS, or chose to keep them): every one, with why. */
export const keepRecords = (rows: readonly Remembered[], why: string): DomainDnsRemoval => ({ removed: [], left: rows.map((r) => ({ name: absolute(r.name, r.zone), type: r.type, value: r.value, why })) });

/**
 * Deletes the records Basecamp made for a domain, and only those: each is looked up at the provider by its id and deleted when it still is what was made. One changed since is left,
 * with what it is now. With `dryRun` nothing is deleted. A provider that cannot be read leaves its records, with the reason.
 */
export async function removeRecords(env: Env, rows: readonly Remembered[], hostname: string, dryRun: boolean): Promise<DomainDnsRemoval> {
  const out: DomainDnsRemoval = { removed: [], left: [] };
  const groups = new Map<string, Remembered[]>();
  for (const r of rows) groups.set(`${r.connectionId}/${r.zone}`, [...(groups.get(`${r.connectionId}/${r.zone}`) ?? []), r]);
  for (const group of groups.values()) {
    const sample = group[0]!;
    const done = new Set<string>();
    const named = (r: Remembered) => ({ name: absolute(r.name, r.zone), type: r.type, value: r.value });
    try {
      const [conn] = await env.db.select().from(dnsConnection).where(and(eq(dnsConnection.id, sample.connectionId), eq(dnsConnection.organisationId, env.by.organisationId)));
      if (!conn) throw new DnsProviderError("not_found", "The DNS connection is gone.");
      const m: Managed = { conn, zone: sample.zone };
      const adapter = adapterOf(m, env);
      const now = await adapter.listRecords(m.zone);
      for (const r of group) {
        const at = now.find((x) => x.id === r.providerRecordId);
        if (!at) out.left.push({ ...named(r), why: "It is no longer at the provider." });
        else if (at.name !== r.name || at.type !== r.type || at.value !== r.value) out.left.push({ ...named(r), why: `It was changed at the provider since: it is now ${text(at)}.` });
        else {
          if (!dryRun) {
            await adapter.deleteRecord(m.zone, r.providerRecordId);
            await audit(env, "dnsRecordsRemove", m, { recordId: r.providerRecordId, record: { name: r.name, type: r.type, value: r.value }, domain: hostname });
          }
          out.removed.push(named(r));
        }
        done.add(r.id); // after the call: a delete that fails leaves its record in the catch below
      }
    } catch (e) {
      const why = e instanceof DnsProviderError || e instanceof UnreadableCredentialsError ? e.message : "The DNS provider could not be asked.";
      if (env.log && !(e instanceof DnsProviderError)) logError(env.log, e instanceof UnreadableCredentialsError ? e.cause : e, "domain dns records removal");
      for (const r of group) if (!done.has(r.id)) out.left.push({ ...named(r), why });
    }
  }
  return out;
}
