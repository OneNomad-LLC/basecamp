import { and, eq, inArray } from "drizzle-orm";
import { dnsLimits, dnsProviderLabel, type createDnsRecordInputSchema, type DnsImportResult, type DnsProvider, type DnsRecord, type DnsZone, type importDnsZoneInputSchema, type updateDnsRecordInputSchema } from "@onenomad/schema/entities/dns";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import type { z } from "zod";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { app, dnsConnection, domain, project } from "../db/schema.ts";
import { DnsProviderError, absolute, type DnsAdapter, type DnsRecord as ProviderRecord, type DnsRecordInput } from "../dns/adapter.ts";
import { adapterFor, readCredentials, UnreadableCredentialsError } from "../dns/index.ts";
import { checkRecord, readOnlyReason, type Checked } from "../dns/validate.ts";
import { planImport } from "../dns/import-plan.ts";
import { parseZoneFile } from "../dns/zonefile.ts";
import type { Ctx as HandleCtx, Registrar } from "../http/handle.ts";
import { logError } from "../logger.ts";
import type { AnyRoute } from "@onenomad/schema/routes/registry";

// DNS records (task 12.2): a managed zone's records are read from the provider every time and written to it at once; Basecamp keeps none. Every value is checked
// (dns/validate.ts) before the provider is called, and every change is an audit event with the record's name, type and value, which are public DNS data (never a token).
// An audit event is written after the provider call, so a failure writing it cannot take the change back: the provider is the record of what happened.

type Ctx = Pick<HandleCtx<AnyRoute>, "deps" | "principal" | "authorize">;
type Create = z.infer<typeof createDnsRecordInputSchema>;
type Update = z.infer<typeof updateDnsRecordInputSchema>;
type Import = z.infer<typeof importDnsZoneInputSchema>;

const conflict = (reason: ConflictReason, message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));
const invalid = (issues: { path: string; message: string }[]) =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: issues.map((i) => ({ in: "body" as const, ...i })) }, { message: issues.map((i) => i.message).join(" "), hint: "Nothing was sent to the provider. Fix the value and try again." }));
/** The provider said no: its reason is the message (the adapters keep tokens out of it). A zone or record that is not there is a 404. */
const viaProvider = async <T>(call: () => Promise<T>): Promise<T> => {
  try { return await call(); } catch (e) {
    if (!(e instanceof DnsProviderError)) throw e;
    if (e.reason === "not_found") throw new ApiException(apiError("not_found"));
    throw new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "provider", message: e.message }] }, { message: e.message, hint: "Nothing was changed at the provider. Check the token's rights and the value, then try again." }));
  }
};

const label = (zone: string, name: string): string => absolute(name, zone);
/** A value longer than this is cut where it is shown (a long TXT record), in a message and in an audit event. */
const MAX_SHOWN_VALUE = 200;
/** The most bad lines an import refusal names;. */
const MAX_SHOWN_PROBLEMS = 50;
const shown = (v: string): string => (v.length > MAX_SHOWN_VALUE ? `${v.slice(0, MAX_SHOWN_VALUE)}…` : v);

async function open(ctx: Ctx, rawZone: string, forChange: boolean): Promise<{ zone: DnsZone; adapter: DnsAdapter; provider: DnsProvider; connection: string }> {
  const p = ctx.principal!;
  await ctx.authorize({ organisationId: p.organisationId, projectId: null });
  const name = rawZone.trim().toLowerCase().replace(/\.$/, "");
  const rows = await ctx.deps.db.select().from(dnsConnection).where(eq(dnsConnection.organisationId, p.organisationId));
  // The connection whose provider answers for the zone, else any that reaches it.
  const row = rows.find((r) => r.zones.some((z) => z.name === name && !z.servedElsewhere)) ?? rows.find((r) => r.zones.some((z) => z.name === name));
  const info = row?.zones.find((z) => z.name === name);
  if (!row || !info) throw new ApiException(apiError("not_found"));
  if (forChange && !info.writable) throw conflict("dns_zone_read_only", `${name} can be read but not changed: ${info.note ?? "the provider does not let this token change it."}`, "Nothing was sent to the provider.");
  let credentials;
  try { credentials = readCredentials(row.credentials, ctx.deps.key); } catch (e) {
    if (!(e instanceof UnreadableCredentialsError)) throw e;
    if (ctx.deps.log) logError(ctx.deps.log, e.cause, "dns credentials");
    throw invalid([{ path: "credentials", message: e.message }]);
  }
  return { zone: { name, provider: row.provider, connection: { id: row.id as DnsZone["connection"]["id"], name: row.name }, writable: info.writable, note: info.note, servedElsewhere: info.servedElsewhere ?? null }, adapter: adapterFor(credentials, { baseUrl: ctx.deps.config.dnsApiUrls?.[credentials.provider] }), provider: credentials.provider, connection: row.name };
}

/** The app domains that serve these record names, by hostname. */
async function usersOf(ctx: Ctx, zone: string, names: string[]): Promise<Map<string, NonNullable<DnsRecord["usedBy"]>>> {
  if (names.length === 0) return new Map();
  const rows = await ctx.deps.db.select({ hostname: domain.hostname, p: project, a: app }).from(domain)
    .innerJoin(app, eq(app.id, domain.appId)).innerJoin(project, eq(project.id, app.projectId))
    .where(and(eq(domain.organisationId, ctx.principal!.organisationId), inArray(domain.hostname, [...new Set(names.map((n) => label(zone, n)))])));
  return new Map(rows.map((r) => [r.hostname, { hostname: r.hostname, project: { slug: r.p.slug, name: r.p.name }, app: { slug: r.a.slug, name: r.a.name } }]));
}

const present = (r: ProviderRecord, zone: DnsZone, users: Map<string, NonNullable<DnsRecord["usedBy"]>>): DnsRecord => {
  const why = readOnlyReason(r) ?? (zone.writable ? null : `${zone.name} is read only for this token.`);
  return { id: r.id, name: r.name, type: r.type, value: r.value, ttl: r.ttl, priority: r.priority, proxied: r.proxied, editable: why === null, readOnlyReason: why, usedBy: users.get(label(zone.name, r.name)) ?? null };
};

const target = (zone: string) => ({ type: "dns_zone", id: zone });
const summaryOf = (r: Pick<Checked, "name" | "type" | "value" | "ttl" | "priority">) => ({ name: r.name, type: r.type, value: shown(r.value), ttl: r.ttl, priority: r.priority });

export default (handle: Registrar) => {
  const ready = (zone: string, provider: DnsProvider, input: DnsRecordInput, others: readonly ProviderRecord[]): Checked => {
    const { record, issues, clash } = checkRecord(zone, provider, input, others);
    if (issues.length) throw invalid(issues);
    if (clash) throw conflict("dns_record_clash", clash, "Nothing was sent to the provider.");
    return record;
  };
  const readOnly = (r: Pick<ProviderRecord, "name" | "type">) => {
    const why = readOnlyReason(r);
    if (why) throw conflict("dns_record_read_only", why, "Nothing was sent to the provider.");
  };
  const find = (records: readonly ProviderRecord[], id: string): ProviderRecord => {
    const r = records.find((x) => x.id === id);
    if (!r) throw new ApiException(apiError("not_found"));
    return r;
  };

  handle(routes.dnsRecordsList, async (ctx) => {
    const z = await open(ctx, ctx.params.zone, false);
    const records = await viaProvider(() => z.adapter.listRecords(z.zone.name));
    const users = await usersOf(ctx, z.zone.name, records.map((r) => r.name));
    const rank = (r: ProviderRecord) => (r.name === "@" ? 0 : 1);
    const items = records.map((r) => present(r, z.zone, users)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.type.localeCompare(b.type) || a.value.localeCompare(b.value));
    return { zone: z.zone, items };
  });

  handle(routes.dnsRecordsAdd, async (ctx) => {
    const z = await open(ctx, ctx.params.zone, true);
    const existing = await viaProvider(() => z.adapter.listRecords(z.zone.name));
    const record = ready(z.zone.name, z.provider, ctx.body as Create, existing);
    if (record.type === "NS" && record.name === "@") readOnly(record);
    const users = await usersOf(ctx, z.zone.name, [record.name]);
    const detail = { zone: z.zone.name, provider: z.provider, connection: z.connection, record: summaryOf(record) };
    if (ctx.dryRun) return ctx.plan({ summary: `Would add ${record.type} ${label(z.zone.name, record.name)} -> ${shown(record.value)} at ${dnsProviderLabel(z.provider)}.`, wouldDo: [{ action: "add DNS record", target: label(z.zone.name, record.name), detail }], warnings: [] });
    const made = await viaProvider(() => z.adapter.createRecord(z.zone.name, record));
    const p = ctx.principal!;
    await recordAudit(ctx.deps.db, { by: p, action: routeAuditAction.dnsRecordsAdd!, target: target(z.zone.name), organisationId: p.organisationId, ip: ctx.ip, detail: { ...detail, recordId: made.id } });
    return present(made, z.zone, users);
  });

  handle(routes.dnsRecordsUpdate, async (ctx) => {
    const z = await open(ctx, ctx.params.zone, true);
    const existing = await viaProvider(() => z.adapter.listRecords(z.zone.name));
    const cur = find(existing, ctx.params.record);
    readOnly(cur);
    const b = ctx.body as Update;
    const retyped = b.type !== undefined && b.type !== cur.type;
    const merged = { name: b.name ?? cur.name, type: b.type ?? cur.type, value: b.value ?? cur.value, ttl: b.ttl !== undefined ? b.ttl : cur.ttl, priority: b.priority !== undefined ? b.priority : retyped ? null : cur.priority };
    const record = ready(z.zone.name, z.provider, merged, existing.filter((r) => r.id !== cur.id));
    if (record.type === "NS" && record.name === "@") readOnly(record);
    const users = await usersOf(ctx, z.zone.name, [cur.name, record.name]);
    const detail = { zone: z.zone.name, provider: z.provider, connection: z.connection, recordId: cur.id, before: summaryOf(cur), record: summaryOf(record) };
    const warnings = [cur.name, record.name].flatMap((n) => { const u = users.get(label(z.zone.name, n)); return u ? [`${u.hostname} is an address of the app ${u.app.name} in ${u.project.name}; changing the record can take the app's address away.`] : []; });
    if (ctx.dryRun) return ctx.plan({ summary: `Would change ${cur.type} ${label(z.zone.name, cur.name)} at ${dnsProviderLabel(z.provider)} to ${record.type} ${label(z.zone.name, record.name)} -> ${shown(record.value)}.`, wouldDo: [{ action: "change DNS record", target: label(z.zone.name, cur.name), detail }], warnings: [...new Set(warnings)] });
    const made = await viaProvider(() => z.adapter.updateRecord(z.zone.name, cur.id, record));
    const p = ctx.principal!;
    await recordAudit(ctx.deps.db, { by: p, action: routeAuditAction.dnsRecordsUpdate!, target: target(z.zone.name), organisationId: p.organisationId, ip: ctx.ip, detail });
    return present(made, z.zone, users);
  });

  handle(routes.dnsRecordsRemove, async (ctx) => {
    const z = await open(ctx, ctx.params.zone, true);
    const cur = find(await viaProvider(() => z.adapter.listRecords(z.zone.name)), ctx.params.record);
    readOnly(cur);
    const u = (await usersOf(ctx, z.zone.name, [cur.name])).get(label(z.zone.name, cur.name));
    const detail = { zone: z.zone.name, provider: z.provider, connection: z.connection, recordId: cur.id, record: summaryOf(cur) };
    if (ctx.dryRun) return ctx.plan({ summary: `Would delete ${cur.type} ${label(z.zone.name, cur.name)} -> ${shown(cur.value)} at ${dnsProviderLabel(z.provider)}.`, wouldDo: [{ action: "delete DNS record", target: label(z.zone.name, cur.name), detail }], warnings: u ? [`${u.hostname} is an address of the app ${u.app.name} in ${u.project.name}; deleting the record can take the app's address away.`] : [] });
    await viaProvider(() => z.adapter.deleteRecord(z.zone.name, cur.id));
    const p = ctx.principal!;
    await recordAudit(ctx.deps.db, { by: p, action: routeAuditAction.dnsRecordsRemove!, target: target(z.zone.name), organisationId: p.organisationId, ip: ctx.ip, detail });
    return { id: cur.id, deleted: true as const };
  });

  // Zone import (task 12.4): the file is read and every record checked, against the zone as it will be after the import, before the first provider call.
  handle(routes.dnsZoneImport, async (ctx) => {
    const z = await open(ctx, ctx.params.zone, true);
    const parsed = parseZoneFile((ctx.body as Import).zoneFile, z.zone.name);
    // Before the provider is asked anything, on a dry run too: one import is one bounded piece of work.
    if (parsed.records.length > dnsLimits.maxImportRecords) {
      throw invalid([{ path: "zoneFile", message: `The zone file holds ${parsed.records.length} records; one import takes at most ${dnsLimits.maxImportRecords}. Split the file and import it in parts.` }]);
    }
    const existing = await viaProvider(() => z.adapter.listRecords(z.zone.name));
    const plan = planImport(z.zone.name, z.provider, parsed.records, parsed.skipped, existing);
    const bad = [...parsed.bad, ...plan.bad].sort((a, b) => a.line - b.line);
    if (bad.length) throw invalid(bad.slice(0, MAX_SHOWN_PROBLEMS).map((b) => ({ path: `line ${b.line}`, message: `Line ${b.line}: ${b.message}` })));
    const count = (action: "add" | "change" | "leave") => plan.items.filter((i) => i.action === action).length;
    const at = dnsProviderLabel(z.provider);
    const skipText = `${plan.skipped.length} skipped`;
    if (ctx.dryRun) {
      const wouldDo = plan.items.map((i) => ({ action: `${i.action} DNS record`, target: `${i.record.type} ${label(z.zone.name, i.record.name)} -> ${shown(i.record.value)}`, detail: { line: i.line, ...(i.existing ? { recordId: i.existing.id, was: shown(i.existing.value) } : {}) } }));
      const warnings = [...plan.items.flatMap((i) => i.notes.map((n) => `Line ${i.line}: ${n}`)), ...plan.skipped.map((s) => `Line ${s.line} skipped: ${s.why}`)];
      return ctx.plan({ summary: `Would add ${count("add")}, change ${count("change")} and leave ${count("leave")} alone at ${at}; ${skipText}.`, wouldDo, warnings });
    }
    const p = ctx.principal!;
    const base = { zone: z.zone.name, provider: z.provider, connection: z.connection, import: true };
    const results: DnsImportResult["results"] = [];
    // A failure that is not the provider's refusal of one record (a database error, a bug) stops the loop: the records already applied stay, are counted, and the summary event is still written.
    let stopped = false;
    try {
      for (const i of plan.items) {
        const row = { line: i.line, action: i.action, name: i.record.name, type: i.record.type, value: shown(i.record.value), note: i.notes.join(" ") || null };
        if (i.action === "leave") { results.push({ ...row, ok: true, error: null }); continue; }
        try {
          const made = i.action === "add" ? await z.adapter.createRecord(z.zone.name, i.record) : await z.adapter.updateRecord(z.zone.name, i.existing!.id, i.record);
          results.push({ ...row, ok: true, error: null }); // counted before its audit event: the provider has it either way
          const detail = { ...base, recordId: made.id, record: summaryOf(i.record), ...(i.existing ? { before: summaryOf(i.existing) } : {}) };
          await recordAudit(ctx.deps.db, { by: p, action: i.action === "add" ? routeAuditAction.dnsRecordsAdd! : routeAuditAction.dnsRecordsUpdate!, target: target(z.zone.name), organisationId: p.organisationId, ip: ctx.ip, detail });
        } catch (e) {
          if (!(e instanceof DnsProviderError)) throw e;
          results.push({ ...row, ok: false, error: e.message });
        }
      }
    } catch (e) {
      stopped = true;
      if (ctx.deps.log) logError(ctx.deps.log, e, "dns zone import");
    }
    const done = (action: string) => results.filter((r) => r.action === action && r.ok).length;
    const out = { zone: z.zone.name, added: done("add"), changed: done("change"), left: done("leave"), failed: results.filter((r) => !r.ok).length, results, skipped: plan.skipped };
    await recordAudit(ctx.deps.db, { by: p, action: routeAuditAction.dnsZoneImport!, target: target(z.zone.name), organisationId: p.organisationId, ip: ctx.ip, detail: { ...base, added: out.added, changed: out.changed, left: out.left, failed: out.failed, skipped: plan.skipped.length, ...(stopped ? { stopped: true, notTried: plan.items.length - results.length } : {}) } });
    if (stopped) {
      const applied = out.added + out.changed;
      throw new ApiException(apiError("internal", undefined, {
        message: `The import stopped part way: ${applied} record${applied === 1 ? " was" : "s were"} applied at ${at} (${out.added} added, ${out.changed} changed), ${out.failed} failed and ${plan.items.length - results.length} were not tried.`,
        hint: "Records already in place are left alone, so run the same import again to finish it. The server log has the cause.",
      }));
    }
    return out;
  });
};
