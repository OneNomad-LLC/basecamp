import { dnsCredentialsInputSchema, dnsProviderNames, type DnsConnection } from "@onenomad/schema/entities/dns";
import { z } from "zod";
import { tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// DNS connections (phase 12): the account's links to DigitalOcean, Porkbun and Cloudflare. The owner's alone. A token that goes in is never returned.
const connection = z.string().min(1).describe("The connection's name or id (`dns_...`), from list_dns_connections.");
const credentials = dnsCredentialsInputSchema.describe("`provider` and its secret: `digitalocean` or `cloudflare` with `token`; `porkbun` with `apiKey` and `secretKey` (API Access must also be switched on for each domain at Porkbun, or the domain is listed read-only). The secret is stored encrypted and never shown again, so do not repeat it in a reply.");

const nameOf = (p: string): string => dnsProviderNames[p as keyof typeof dnsProviderNames] ?? p;
const zonesText = (c: Pick<DnsConnection, "zones">): string => (c.zones.length ? c.zones.map((z) => (z.writable ? z.name : `${z.name} (read-only)`)).join(", ") : "no zones");
const line = (c: DnsConnection): string => `${c.name} -> ${nameOf(c.provider)}; ${zonesText(c)}; ${c.lastError ? `failing: ${c.lastError}` : "ok"}`;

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
    name: "list_dns_zones", title: "List the DNS zones", ops: ["dnsZonesList"], input: z.object({}),
    description: "The zones of every connection with their provider, asking each provider now. A connection whose provider cannot be asked is in `problems`. Needs the `domains` scope and the owner. Returns `{ items, problems }`.",
    run: async (_a, { client, signal }) => { const l = await client.dnsZonesList({ signal }); return read(l, `${plural(l.items.length, "zone")}${l.items.map((z) => `\n${z.name} (${nameOf(z.provider)}, ${z.connection.name}${z.writable ? "" : ", read-only"})`).join("")}${l.problems.map((p) => `\n${p.connection}: ${p.error}`).join("")}`); },
  }),
];
