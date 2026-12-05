import { and, eq, or } from "drizzle-orm";
import { dnsCredentialsInputSchema, dnsLimits, dnsProviderNames, type DnsConnection, type DnsCredentialsInput, type DnsZone } from "@onenomad/schema/entities/dns";
import type { ConflictReason } from "@onenomad/schema/error-details";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import type { AnyRoute } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { encrypt } from "../crypto.ts";
import { dnsConnection } from "../db/schema.ts";
import type { DnsZoneInfo } from "../dns/adapter.ts";
import { adapterFor, reasonOf, readCredentials } from "../dns/index.ts";
import type { Ctx, Registrar } from "../http/handle.ts";

// DNS connections (task 12.1): the account's links to DigitalOcean, Porkbun and Cloudflare, all of it the owner's (`routeRoles` says owner). A token is stored
// encrypted and never answered, logged or audited; a refusal carries the provider's reason, which the adapters keep free of it. The adapters are in src/dns/.
// Basecamp only calls the provider's API: disconnecting forgets the token and leaves every record where it is.

type C = Pick<Ctx<AnyRoute>, "deps" | "dryRun" | "ip" | "plan">;
type Row = typeof dnsConnection.$inferSelect;
const iso = (d: Date): string => d.toISOString();
const notFound = () => new ApiException(apiError("not_found"));
const conflict = (reason: ConflictReason, message: string, hint: string) => new ApiException(apiError("conflict", { reason }, { message, hint }));
/** A credentials field the provider would not accept. The provider's reason is the message itself, so the CLI and an agent say it without reading the issue list. */
const refused = (path: string, message: string) =>
  new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path, message }] }, { message, hint: "Check the token, the provider it is for and what it may do there, then try again." }));
const target = (r: { id: string }) => ({ type: "dns_connection", id: r.id });

const toConnection = (r: Row): DnsConnection => ({
  id: r.id as DnsConnection["id"], name: r.name, provider: r.provider, zones: r.zones, zonesCheckedAt: r.zonesCheckedAt ? iso(r.zonesCheckedAt) : null,
  lastError: r.lastError, createdAt: iso(r.createdAt), updatedAt: iso(r.updatedAt),
});

/** What the provider says to these credentials: its zones, or why not. */
async function reach(ctx: C, c: DnsCredentialsInput): Promise<{ zones: DnsZoneInfo[]; error: null } | { zones: []; error: string }> {
  try { return { zones: await adapterFor(c, { baseUrl: ctx.deps.config.dnsApiUrls?.[c.provider] }).listZones(), error: null }; }
  catch (e) { return { zones: [], error: reasonOf(e, c.provider) }; }
}

/** The first zone of `zones` that another connection already reaches, with that connection's name. */
function clash(zones: readonly { name: string }[], others: readonly Row[]): { zone: string; connection: string } | null {
  for (const z of zones) {
    const other = others.find((o) => o.zones.some((x) => x.name === z.name));
    if (other) return { zone: z.name, connection: other.name };
  }
  return null;
}
const clashError = (c: { zone: string; connection: string }) =>
  conflict("dns_zone_in_two_connections", `The zone ${c.zone} is already reached through the connection ${c.connection}.`, "A zone can be in one connection only, so Basecamp never has two providers to write to. Use a token that does not reach it, or disconnect the other connection first.");

const zoneNote = (zones: readonly DnsZoneInfo[]): string[] => {
  const shut = zones.filter((z) => !z.writable);
  return shut.length ? [`${shut.length} zone${shut.length === 1 ? " is" : "s are"} visible but cannot be changed: ${shut.map((z) => z.name).join(", ")}. ${shut[0]!.note ?? ""}`.trim()] : [];
};

async function find(ctx: C, organisationId: string, ref: string): Promise<Row> {
  const [row] = await ctx.deps.db.select().from(dnsConnection).where(and(eq(dnsConnection.organisationId, organisationId), or(eq(dnsConnection.id, ref), eq(dnsConnection.name, ref))));
  if (!row) throw notFound();
  return row;
}
const others = (ctx: C, organisationId: string, except?: string): Promise<Row[]> =>
  ctx.deps.db.select().from(dnsConnection).where(eq(dnsConnection.organisationId, organisationId)).then((rows) => rows.filter((r) => r.id !== except));

const takenName = async (ctx: C, organisationId: string, name: string, except?: string): Promise<void> => {
  if ((await others(ctx, organisationId, except)).some((r) => r.name === name)) throw conflict("dns_name_taken", `A DNS connection named ${name} already exists.`, "Pick another name.");
};

export default (handle: Registrar) => {
  handle(routes.dnsConnectionsList, async (ctx) => {
    const rows = await ctx.deps.db.select().from(dnsConnection).where(eq(dnsConnection.organisationId, ctx.principal!.organisationId)).orderBy(dnsConnection.createdAt, dnsConnection.id);
    return { items: rows.map(toConnection) };
  });

  handle(routes.dnsConnectionsCreate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    const b = ctx.body as { name: string; credentials: DnsCredentialsInput };
    const credentials = dnsCredentialsInputSchema.parse(b.credentials);
    const existing = await others(ctx, p.organisationId);
    if (existing.length >= dnsLimits.maxConnections) throw conflict("dns_connection_limit", `There are already ${dnsLimits.maxConnections} DNS connections.`, "Disconnect one you do not use.");
    await takenName(ctx, p.organisationId, b.name);
    const reached = await reach(ctx, credentials);
    if (reached.error) throw refused("credentials", reached.error);
    const hit = clash(reached.zones, existing);
    if (hit) throw clashError(hit);
    const detail = { name: b.name, provider: credentials.provider, zones: reached.zones.length };
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would connect ${dnsProviderNames[credentials.provider]} as ${b.name}: ${reached.zones.length} zone${reached.zones.length === 1 ? "" : "s"} (${reached.zones.map((z) => z.name).join(", ") || "none"}).`, wouldDo: [{ action: "connect DNS provider", target: b.name, detail }], warnings: zoneNote(reached.zones) });
    }
    const row = await db.transaction(async (tx) => {
      const [saved] = await tx.insert(dnsConnection).values({
        id: newId(idPrefixes.dnsConnection), organisationId: p.organisationId, name: b.name, provider: credentials.provider, credentials: encrypt(JSON.stringify(credentials), key),
        zones: reached.zones, zonesCheckedAt: clock(), lastError: null,
      }).returning();
      await recordAudit(tx, { by: p, action: routeAuditAction.dnsConnectionsCreate!, target: target(saved!), organisationId: p.organisationId, ip: ctx.ip, detail });
      return saved!;
    });
    return toConnection(row);
  });

  handle(routes.dnsConnectionsUpdate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const row = await find(ctx, p.organisationId, ctx.params.connection);
    const b = ctx.body as { name?: string; credentials?: DnsCredentialsInput };
    const credentials = b.credentials === undefined ? null : dnsCredentialsInputSchema.parse(b.credentials);
    if (credentials && credentials.provider !== row.provider) {
      throw refused("credentials.provider", `${row.name} is a ${dnsProviderNames[row.provider as keyof typeof dnsProviderNames] ?? row.provider} connection: a new token must be for the same provider. Connect the other provider as a new connection.`);
    }
    if (b.name !== undefined && b.name !== row.name) await takenName(ctx, p.organisationId, b.name, row.id);
    const reached = credentials ? await reach(ctx, credentials) : null;
    if (reached?.error) throw refused("credentials", reached.error);
    if (reached) { const hit = clash(reached.zones, await others(ctx, p.organisationId, row.id)); if (hit) throw clashError(hit); }
    const name = b.name ?? row.name;
    const detail = { name, provider: row.provider, renamed: name !== row.name, tokenReplaced: credentials !== null };
    if (ctx.dryRun) return ctx.plan({ summary: `Would change the DNS connection ${row.name}${credentials ? ": a new token, which reaches the zones it reaches now" : ""}.`, wouldDo: [{ action: "change DNS connection", target: row.name, detail }], warnings: reached ? zoneNote(reached.zones) : [] });
    const saved = await db.transaction(async (tx) => {
      const [r] = await tx.update(dnsConnection).set({
        name, updatedAt: clock(),
        ...(credentials && reached ? { credentials: encrypt(JSON.stringify(credentials), key), zones: reached.zones, zonesCheckedAt: clock(), lastError: null } : {}),
      }).where(eq(dnsConnection.id, row.id)).returning();
      await recordAudit(tx, { by: p, action: routeAuditAction.dnsConnectionsUpdate!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail });
      return r!;
    });
    return toConnection(saved);
  });

  handle(routes.dnsConnectionsDelete, async (ctx) => {
    const { db } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const row = await find(ctx, p.organisationId, ctx.params.connection);
    if (ctx.dryRun) return ctx.plan({ summary: `Would forget the token of ${row.name}. Every record stays at ${dnsProviderNames[row.provider as keyof typeof dnsProviderNames] ?? row.provider}.`, wouldDo: [{ action: "disconnect DNS provider", target: row.name }], warnings: [] });
    await db.transaction(async (tx) => {
      await tx.delete(dnsConnection).where(eq(dnsConnection.id, row.id));
      await recordAudit(tx, { by: p, action: routeAuditAction.dnsConnectionsDelete!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail: { name: row.name, provider: row.provider } });
    });
    return { id: row.id as DnsConnection["id"], deleted: true as const };
  });

  handle(routes.dnsConnectionsTest, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const p = ctx.principal!;
    await ctx.authorize({ organisationId: p.organisationId, projectId: null });
    const row = await find(ctx, p.organisationId, ctx.params.connection);
    if (ctx.dryRun) return ctx.plan({ summary: `Would check the token of ${row.name} against its provider and list its zones.`, wouldDo: [{ action: "test DNS connection", target: row.name }], warnings: [] });
    let credentials: DnsCredentialsInput | null = null;
    try { credentials = readCredentials(row.credentials, key); } catch { /* the install key was replaced: said below */ }
    const reached = credentials ? await reach(ctx, credentials) : { zones: [] as DnsZoneInfo[], error: "The stored token cannot be read, because the install's key was replaced. Replace the token." };
    const hit = reached.error === null ? clash(reached.zones, await others(ctx, p.organisationId, row.id)) : null;
    const error = reached.error ?? (hit ? clashError(hit).error.message : null);
    // A failed check keeps the zones of the last good one: the list is what the token reached, not what it reached today.
    await db.update(dnsConnection).set({ lastError: error, ...(reached.error === null ? { zones: reached.zones, zonesCheckedAt: clock() } : {}) }).where(eq(dnsConnection.id, row.id));
    await recordAudit(db, { by: p, action: routeAuditAction.dnsConnectionsTest!, target: target(row), organisationId: p.organisationId, ip: ctx.ip, detail: { name: row.name, provider: row.provider, ok: error === null } });
    return { ok: error === null, error, zones: reached.error === null ? reached.zones : row.zones };
  });

  handle(routes.dnsZonesList, async (ctx) => {
    const { db, key } = ctx.deps;
    const rows = await db.select().from(dnsConnection).where(eq(dnsConnection.organisationId, ctx.principal!.organisationId)).orderBy(dnsConnection.createdAt, dnsConnection.id);
    const asked = await Promise.all(rows.map(async (r) => {
      try { return { row: r, ...(await reach(ctx, readCredentials(r.credentials, key))) }; }
      catch { return { row: r, zones: [] as DnsZoneInfo[], error: "The stored token cannot be read, because the install's key was replaced. Replace the token." }; }
    }));
    const items: DnsZone[] = [];
    const problems: { connection: string; error: string }[] = [];
    const owner = new Map<string, string>();
    for (const a of asked) {
      if (a.error) { problems.push({ connection: a.row.name, error: a.error }); continue; }
      for (const z of a.zones) {
        const first = owner.get(z.name);
        if (first) { problems.push({ connection: a.row.name, error: `The zone ${z.name} is also reached through ${first}, so it is listed there only.` }); continue; }
        owner.set(z.name, a.row.name);
        items.push({ name: z.name, provider: a.row.provider, connection: { id: a.row.id as DnsZone["connection"]["id"], name: a.row.name }, writable: z.writable, note: z.note });
      }
    }
    return { items: items.sort((x, y) => x.name.localeCompare(y.name)), problems };
  });
};
