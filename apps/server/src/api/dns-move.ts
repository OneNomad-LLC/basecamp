import { eq } from "drizzle-orm";
import { dnsProviderLabel, dnsRecordTypes, type DnsNameservers, type DnsProvider, type DnsZoneCopyResult } from "@onenomad/schema/entities/dns";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { dnsConnection } from "../db/schema.ts";
import { DnsProviderError, type DnsRecord as ProviderRecord } from "../dns/adapter.ts";
import { planImport } from "../dns/import-plan.ts";
import { addressLookup, answeredBy, hostKey, markServedElsewhere, nameserverLookup, publicNameservers } from "../dns/index.ts";
import type { ParsedRecord, SkippedLine } from "../dns/zonefile.ts";
import type { Registrar } from "../http/handle.ts";
import { createZoneAt, refuseZoneCreate, serialised } from "./dns.ts";
import { adapterOf, applyPlan, conflict, connectionsFor, invalid, label, notSeenOf, registrarOf, shown, stoppedPartWay, tally, target, viaProvider, zoneNameOf, zoneOf } from "./dns-records.ts";

// Moving a domain's DNS: a zone copied from one connection to another (made at the target first when its provider makes zones through its API), and the
// domain's nameservers read and set at its registrar (a connected Porkbun that lists it). A copy is planned and applied as a zone-file import is
// (dns/import-plan.ts), so it adds, changes or leaves records and never deletes one. Switching nameservers is refused when it would take the domain dark: the
// target does not have the zone, or DNSSEC records are set at the registry.

type Conn = typeof dnsConnection.$inferSelect;
type Converted = DnsZoneCopyResult["converted"][number];

const notFound = (message: string, hint: string) => new ApiException(apiError("not_found", undefined, { message, hint }));
const byRef = (rows: readonly Conn[], ref: string): Conn => {
  const row = rows.find((r) => r.id === ref || r.name === ref);
  if (!row) throw notFound(`There is no DNS connection ${ref}.`, "List them with `camp dns connections`.");
  return row;
};
const holding = (row: Conn, zone: string) => row.zones.find((z) => z.name === zone);
const named = (row: Conn) => `${dnsProviderLabel(row.provider)} (${row.name})`;
const ref = (row: Conn) => ({ connection: { id: row.id as DnsNameservers["providers"][number]["connection"]["id"], name: row.name }, provider: row.provider });
const recordText = (r: { type: string; name: string; value: string }) => `${r.type} ${r.name} ${shown(r.value)}`;
/** Which record types point a name at another the way an ALIAS does: Porkbun's ALIAS, and Cloudflare's CNAME at the apex, which it flattens. */
const aliasLike = (r: Pick<ProviderRecord, "type" | "name">) => r.type === "ALIAS" || (r.type === "CNAME" && r.name === "@");
const ALIAS_NOTE = "Resolved to the target's addresses when copied: these do not follow later changes to them.";
const PROXIED_NOTE = "Proxied by Cloudflare at the source: here it answers with the address itself, without Cloudflare in front.";

/**
 * The source zone's records as the import plan takes them. The apex NS and SOA are skipped (each provider keeps its own), and so is a type Basecamp does not copy;
 * an ALIAS is copied as it is into Porkbun, the one provider that has the type, and elsewhere resolved now to the A and AAAA records it answers with. Each record
 * keeps its place in the source list as its `line`; records made from an ALIAS come after the rest.
 */
async function copyable(records: readonly ProviderRecord[], lookup: ReturnType<typeof addressLookup>, to: DnsProvider) {
  const parsed: ParsedRecord[] = [];
  const skipped: SkippedLine[] = [];
  const converted: Converted[] = [];
  const notes = new Map<number, string[]>();
  let extra = records.length;
  for (const [i, r] of records.entries()) {
    const line = i + 1;
    if (r.type === "SOA") skipped.push({ line, text: recordText(r), why: "The SOA record is kept by each provider." });
    else if (r.type === "NS" && r.name === "@") skipped.push({ line, text: recordText(r), why: "The apex NS records name the zone's nameservers, which are set at the registrar." });
    else if (aliasLike(r) && !(r.type === "ALIAS" && to === "porkbun")) {
      const [v4, v6] = lookup ? await Promise.all([lookup.resolve4(r.value).catch(() => []), lookup.resolve6?.(r.value).catch(() => []) ?? []]) : [[], []];
      if (!v4.length && !v6.length) { skipped.push({ line, text: recordText(r), why: `${r.value} has no address to copy in its place. Add the record at the target by hand.` }); continue; }
      const made = [...v4.map((value) => ({ type: "A", value })), ...v6.map((value) => ({ type: "AAAA", value }))];
      for (const m of made) { parsed.push({ line: ++extra, name: r.name, type: m.type, value: m.value, ttl: r.ttl, priority: null }); notes.set(extra, [`From ${r.type} ${r.name} -> ${r.value}. ${ALIAS_NOTE}`]); }
      converted.push({ name: r.name, type: r.type, value: r.value, records: made.map((m) => `${m.type} ${m.value}`), note: ALIAS_NOTE });
    } else if (!(dnsRecordTypes as readonly string[]).includes(r.type)) skipped.push({ line, text: recordText(r), why: `${r.type} records are not copied.` });
    else {
      parsed.push({ line, name: r.name, type: r.type, value: r.value, ttl: r.ttl, priority: r.priority });
      if (r.proxied) notes.set(line, [PROXIED_NOTE]);
    }
  }
  return { parsed, skipped, converted, notes };
}

/** Records the provider answering now has and the new one lacks. An ALIAS counts as there when the new one answers the name with an address. */
function missingRecords(have: readonly ProviderRecord[], there: readonly ProviderRecord[]): string[] {
  const key = (r: ProviderRecord) => `${r.name} ${r.type} ${r.type === "TXT" ? r.value : r.value.toLowerCase()} ${r.priority ?? ""}`;
  const theirs = new Set(there.map(key));
  const addressed = new Set(there.filter((r) => r.type === "A" || r.type === "AAAA").map((r) => r.name));
  return have
    .filter((r) => r.type !== "SOA" && !(r.type === "NS" && r.name === "@"))
    .filter((r) => (aliasLike(r) ? !addressed.has(r.name) : !theirs.has(key(r))))
    .map(recordText);
}

/** What the registrar has for the domain: its nameservers and whether DNSSEC is on, or why it could not be asked. Asked one call at a time (Porkbun limits the pace). */
async function registrarState(ctx: Parameters<typeof adapterOf>[0], reg: Conn, zone: string): Promise<NonNullable<DnsNameservers["registrar"]>> {
  const a = adapterOf(ctx, reg);
  try {
    const nameservers = (await a.getNameservers!(zone)).map(hostKey).sort();
    return { ...ref(reg), nameservers, dnssec: (await a.dnssecRecords!(zone)) > 0, error: null };
  } catch (e) {
    if (!(e instanceof DnsProviderError)) throw e;
    return { ...ref(reg), nameservers: null, dnssec: null, error: e.message };
  }
}

/** A connection's nameservers for the zone: the provider's own set, or Cloudflare's pair for a zone it holds (none for one it does not). */
async function providerState(ctx: Parameters<typeof adapterOf>[0], row: Conn, zone: string, answering: readonly string[] | null): Promise<DnsNameservers["providers"][number]> {
  const holdsZone = holding(row, zone) !== undefined;
  if (row.provider === "cloudflare" && !holdsZone) return { ...ref(row), holdsZone, nameservers: [], answering: false, error: null };
  try {
    const nameservers = (await adapterOf(ctx, row).nameservers(zone)).map(hostKey).sort();
    return { ...ref(row), holdsZone, nameservers, answering: holdsZone && !!answering && answeredBy(answering, row.provider as DnsProvider, nameservers), error: null };
  } catch (e) {
    if (!(e instanceof DnsProviderError)) throw e;
    return { ...ref(row), holdsZone, nameservers: [], answering: false, error: e.message };
  }
}

async function nameserverState(ctx: Parameters<typeof adapterOf>[0], rows: readonly Conn[], zone: string): Promise<DnsNameservers> {
  const lookup = nameserverLookup(ctx.deps);
  const reg = registrarOf(rows, zone);
  const [answering, registrar] = await Promise.all([lookup ? publicNameservers(zone, lookup) : null, reg ? registrarState(ctx, reg, zone) : null]);
  // When the public lookup tells nothing, the registrar's nameservers say who answers.
  const providers = await Promise.all(rows.map((r) => providerState(ctx, r, zone, answering?.length ? answering : registrar?.nameservers ?? null)));
  return { zone, registrar, answering, providers };
}

export default (handle: Registrar) => {
  handle(routes.dnsZoneCopy, async (ctx) => {
    const zone = zoneNameOf(ctx.params.zone);
    const rows = await connectionsFor(ctx);
    const to = byRef(rows, ctx.body.to);
    const from = ctx.body.from !== undefined ? byRef(rows, ctx.body.from)
      : rows.find((r) => r.id !== to.id && r.zones.some((z) => z.name === zone && !z.servedElsewhere)) ?? rows.find((r) => r.id !== to.id && holding(r, zone));
    if (!from) throw notFound(`No other connection has the zone ${zone} to copy from.`, "List the zones with `camp dns zones`.");
    if (from.id === to.id) throw invalid([{ path: "to", message: `${zone} would be copied from ${to.name} into itself. Copy it to another connection.` }]);
    if (!holding(from, zone)) throw notFound(`${from.name} does not have the zone ${zone}.`, "List the zones with `camp dns zones`.");
    // Copying a zone another provider answers for would publish an old copy of it at the target: only when the caller names that source.
    const stale = holding(from, zone)!.servedElsewhere;
    if (stale && ctx.body.from === undefined) {
      throw conflict("dns_zone_not_live", `${stale} answer for ${zone}, not ${named(from)}, so the records at ${from.name} are not the live ones.`, `Connect the provider that answers (for Cloudflare: \`camp dns connect cloudflare --provider cloudflare --token-stdin\`) and copy from it, or pass \`from\` (\`--from ${from.name}\`) to copy the records at ${from.name} anyway.`);
    }
    const there = holding(to, zone);
    if (!there) refuseZoneCreate(to, zone);
    else if (!there.writable) throw conflict("dns_zone_read_only", `${zone} can be read but not changed at ${to.name}: ${there.note ?? "the provider does not let this token change it."}`, "Nothing was sent to the provider.");

    const toAdapter = adapterOf(ctx, to);
    const source = await viaProvider(() => adapterOf(ctx, from).listRecords(zone));
    const existing = there ? await viaProvider(() => toAdapter.listRecords(zone)) : [];
    const c = await copyable(source, addressLookup(ctx.deps), to.provider as DnsProvider);
    const plan = planImport(zone, to.provider as DnsProvider, c.parsed, c.skipped, existing);
    // A record the target cannot take as it is (a value its checks refuse, a CNAME beside a record it already has) is skipped with the reason, not the whole copy.
    const bad = new Map(plan.bad.map((b) => [b.line, b.message]));
    const items = plan.items.filter((i) => !bad.has(i.line));
    const skipped = [...plan.skipped, ...plan.items.filter((i) => bad.has(i.line)).map((i) => ({ line: i.line, text: recordText(i.record), why: bad.get(i.line)! }))].sort((a, b) => a.line - b.line);
    for (const i of items) i.notes.push(...(c.notes.get(i.line) ?? []));

    const count = (action: string) => items.filter((i) => i.action === action).length;
    const into = named(to);
    if (ctx.dryRun) {
      const wouldDo = [
        ...(there ? [] : [{ action: "create DNS zone", target: zone, detail: { connection: to.name, provider: to.provider } }]),
        ...items.map((i) => ({ action: `${i.action} DNS record`, target: `${i.record.type} ${label(zone, i.record.name)} -> ${shown(i.record.value)}`, detail: { line: i.line, ...(i.existing ? { recordId: i.existing.id, was: shown(i.existing.value) } : {}) } })),
      ];
      const warnings = [
        ...c.converted.map((v) => `${v.type} ${v.name} -> ${v.value} becomes ${v.records.join(", ")}. ${v.note}`),
        ...items.flatMap((i) => i.notes.filter((n) => !n.startsWith("From ")).map((n) => `${recordText(i.record)}: ${n}`)),
        ...skipped.map((s) => `${s.text} skipped: ${s.why}`),
      ];
      return ctx.plan({ summary: `Would ${there ? "" : `make ${zone} at ${into}, then `}copy from ${named(from)} into ${there ? into : "it"}: add ${count("add")}, change ${count("change")} and leave ${count("leave")} alone; ${skipped.length} skipped, ${c.converted.length} converted.`, wouldDo, warnings });
    }

    const info = there ?? await createZoneAt(ctx, to, zone, toAdapter);
    const p = ctx.principal!;
    const base = { zone, provider: to.provider, connection: to.name, copiedFrom: from.name };
    const { results, stopped } = await applyPlan(ctx, zone, toAdapter, items, base);
    const t = tally(results);
    const notTried = items.length - results.length;
    await recordAudit(ctx.deps.db, { by: p, action: routeAuditAction.dnsZoneCopy, target: target(zone), organisationId: p.organisationId, ip: ctx.ip, detail: { ...base, fromProvider: from.provider, created: !there, ...t, skipped: skipped.length, converted: c.converted.length, ...(stopped ? { stopped: true, notTried } : {}) } });
    if (stopped) throw stoppedPartWay("copy", t, notTried, into);
    return { zone, from: ref(from), to: ref(to), created: !there, ...t, results, skipped, converted: c.converted, notSeen: notSeenOf(zoneOf(to, info), rows) };
  });

  handle(routes.dnsNameserversGet, async (ctx) => {
    const zone = zoneNameOf(ctx.params.zone);
    const rows = await connectionsFor(ctx);
    if (!rows.some((r) => holding(r, zone))) throw notFound(`No connection has the zone ${zone}.`, "List the zones with `camp dns zones`.");
    return nameserverState(ctx, rows, zone);
  });

  handle(routes.dnsNameserversSet, async (ctx) => {
    const zone = zoneNameOf(ctx.params.zone);
    const rows = await connectionsFor(ctx);
    const b = ctx.body;
    if ((b.to === undefined) === (b.nameservers === undefined)) throw invalid([{ path: "to", message: "Give `to`, a connection, or `nameservers`, the names to set: one of them." }]);
    const reg = registrarOf(rows, zone);
    if (!reg) throw conflict("dns_no_registrar", `No connected registrar lists ${zone}, so its nameservers cannot be changed from here. Basecamp changes nameservers at Porkbun, for a domain registered there.`, "Set them where the domain is registered.");

    // The provider of each connection that has the zone, with its nameservers for it.
    const nsOf = new Map<string, string[]>();
    for (const r of rows.filter((x) => holding(x, zone))) nsOf.set(r.id, (await viaProvider(() => adapterOf(ctx, r).nameservers(zone))).map(hostKey).sort());
    const answers = (hosts: readonly string[]) => (r: Conn) => nsOf.has(r.id) && answeredBy(hosts, r.provider as DnsProvider, nsOf.get(r.id)!);
    let to: Conn | undefined;
    let wanted: string[];
    if (b.to !== undefined) {
      to = byRef(rows, b.to);
      if (!holding(to, zone)) throw conflict("dns_zone_not_at_target", `${named(to)} does not have the zone ${zone}, so pointing the nameservers there would take the domain dark.`, `Copy the zone there first: \`camp dns copy ${zone} --to ${to.name}\`, or \`camp dns move ${zone} --to ${to.name}\` to copy and switch in one go.`);
      wanted = nsOf.get(to.id)!;
    } else {
      wanted = [...new Set(b.nameservers!.map(hostKey))].sort();
      to = rows.find(answers(wanted));
    }

    const registrar = adapterOf(ctx, reg);
    const before = (await viaProvider(() => registrar.getNameservers!(zone))).map(hostKey).sort();
    if ((await viaProvider(() => registrar.dnssecRecords!(zone))) > 0) {
      throw conflict("dns_dnssec_on", `DNSSEC is on for ${zone} at ${named(reg)}: the registry has its DS records, and the new nameservers would answer without the matching signatures, so validating resolvers would refuse the whole domain.`, "Turn DNSSEC off at the registrar first (remove the DS records), wait a day for resolvers to forget them, then switch the nameservers.");
    }

    // What the provider answering now has that the new one lacks.
    const lookup = nameserverLookup(ctx.deps);
    const live = (lookup ? await publicNameservers(zone, lookup) : null) ?? before;
    const current = rows.find(answers(live));
    const missing = current && to && current.id !== to.id
      ? missingRecords(await viaProvider(() => adapterOf(ctx, current).listRecords(zone)), await viaProvider(() => adapterOf(ctx, to).listRecords(zone)))
      : [];
    const changed = before.join(" ") !== wanted.join(" ");
    const out = { zone, registrar: ref(reg).connection, before, nameservers: wanted, changed, to: to ? ref(to) : null, missing };
    // A switch that would stop records answering, or away from nameservers Basecamp cannot read, needs `force`: an agent that skips the dry run must not cut off a domain's mail.
    const forced = changed && (!current || missing.length > 0);
    if (forced && !b.force) {
      const anyway = "Pass `force` (`--force`) to switch anyway, once the person has seen what would stop answering.";
      if (!current) throw conflict("dns_answering_unknown", `${live.join(", ") || "No nameservers"} answer for ${zone} now, and no connected provider with the zone runs them, so Basecamp cannot tell what they serve or check that the new nameservers have it.`, `Connect the provider that answers now (for Cloudflare: \`camp dns connect cloudflare --provider cloudflare --token-stdin\`) and copy the zone from it: \`camp dns copy ${zone} --to <connection>\`. ${anyway}`);
      throw conflict("dns_records_missing", `${named(to!)} lacks ${missing.length === 1 ? "a record" : `${missing.length} records`} that ${missing.length === 1 ? "answers" : "answer"} for ${zone} now, which would stop answering: ${missing.join("; ")}.`, `Copy them first: \`camp dns copy ${zone} --to ${to!.name}\`, or add them there by hand. ${anyway}`);
    }

    if (ctx.dryRun) {
      const unknown = !current && changed ? [`${live.join(", ") || "No nameservers"} answer for ${zone} now, and they are not a connected provider's, so Basecamp cannot list what the new nameservers lack.`] : [];
      const notConnected = !to && changed ? [`${wanted.join(", ")} are not the nameservers of a connected provider that has the zone, so Basecamp cannot check that they answer for it.`] : [];
      return ctx.plan({
        summary: changed ? `Would set the nameservers of ${zone} at ${named(reg)} from ${before.join(", ")} to ${wanted.join(", ")}${to ? `, ${named(to)}'s` : ""}.` : `${zone} already has these nameservers at ${named(reg)}; nothing would change.`,
        wouldDo: changed ? [{ action: "set nameservers", target: zone, detail: { registrar: reg.name, before, nameservers: wanted, ...(to ? { to: to.name } : {}) } }] : [],
        warnings: [...missing.map((m) => `${m} is answered now and missing at ${to ? named(to) : "the new provider"}.`), ...unknown, ...notConnected, ...(changed ? ["Resolvers follow the change within hours, and some keep the old nameservers for up to two days: keep the old zone as it is until then."] : [])],
      });
    }
    if (!changed) return out;
    await viaProvider(() => registrar.setNameservers!(zone, wanted));
    const p = ctx.principal!;
    // Each connection's copy of the zone is marked again against the nameservers just set, so records are written where the domain will be answered.
    await serialised(ctx.deps.db, p.organisationId, async (tx) => {
      for (const r of await tx.select().from(dnsConnection).where(eq(dnsConnection.organisationId, p.organisationId))) {
        if (!holding(r, zone)) continue;
        const zones = await Promise.all(r.zones.map(async (z) => (z.name !== zone || !z.writable ? z : (await markServedElsewhere([{ name: z.name, writable: true, note: null }], r.provider as DnsProvider, async () => wanted))[0]!)));
        await tx.update(dnsConnection).set({ zones }).where(eq(dnsConnection.id, r.id));
      }
      await recordAudit(tx, { by: p, action: routeAuditAction.dnsNameserversSet, target: target(zone), organisationId: p.organisationId, ip: ctx.ip, detail: { zone, registrar: reg.name, before, nameservers: wanted, to: to?.name ?? null, provider: to?.provider ?? null, missing: missing.length, ...(forced ? { forced: true } : {}) } });
    });
    return out;
  });
};
