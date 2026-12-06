import { dnsCredentialsInputSchema, dnsProviderLabel, type DnsCredentialsInput, type DnsProvider } from "@onenomad/schema/entities/dns";
import { decrypt } from "../crypto.ts";
import { DnsProviderError, type DnsAdapter, type DnsAdapterOptions, type DnsZoneInfo } from "./adapter.ts";
import { CloudflareAdapter } from "./cloudflare.ts";
import { DigitalOceanAdapter } from "./digitalocean.ts";
import { PorkbunAdapter } from "./porkbun.ts";

export const adapterFor = (c: DnsCredentialsInput, o: DnsAdapterOptions = {}): DnsAdapter =>
  c.provider === "digitalocean" ? new DigitalOceanAdapter(c.token, o) : c.provider === "cloudflare" ? new CloudflareAdapter(c.token, o) : new PorkbunAdapter(c.apiKey, c.secretKey, o);

/** A stored token that cannot be read, in practice because the install's key was replaced. The message is the one thing to say; the `cause` (never shown) is what failed. */
export class UnreadableCredentialsError extends Error {
  constructor(cause: unknown) {
    super("The stored token cannot be read, because the install's key was replaced. Replace the token in Settings.", { cause });
    this.name = "UnreadableCredentialsError";
  }
}

/** What a stored connection holds: the credentials as JSON, encrypted with the install key. Throws UnreadableCredentialsError when they cannot be read. */
export function readCredentials(stored: string, key: Buffer): DnsCredentialsInput {
  try { return dnsCredentialsInputSchema.parse(JSON.parse(decrypt(stored, key))); }
  catch (e) { throw new UnreadableCredentialsError(e); }
}

/** How each provider's nameservers are named. */
const providerNameservers: Record<DnsProvider, RegExp> = { digitalocean: /\.digitalocean\.com$/, porkbun: /\.porkbun\.com$/, cloudflare: /\.ns\.cloudflare\.com$/ };
/** How long one zone's nameserver lookup may take before it counts as unknown. */
const NS_LOOKUP_MS = 3000;

/**
 * Marks the zones whose public nameservers are not the provider's: Porkbun lists every domain registered there, wherever its DNS is served, and a zone can be
 * added at a provider before its nameservers move. Such a zone keeps what the provider says it may do (records can be readied before the move) but says why a
 * change is not seen. A lookup that fails or times out tells nothing, so the zone is left as it was.
 */
export async function markServedElsewhere(zones: readonly DnsZoneInfo[], provider: DnsProvider, resolveNs: (name: string) => Promise<string[]>): Promise<DnsZoneInfo[]> {
  const ours = providerNameservers[provider];
  return Promise.all(zones.map(async (z) => {
    let ns: string[];
    try { ns = await Promise.race([resolveNs(z.name), new Promise<never>((_, no) => setTimeout(() => no(new Error("timeout")), NS_LOOKUP_MS).unref())]); }
    catch { return { ...z, servedElsewhere: null }; }
    const hosts = ns.map((h) => h.toLowerCase().replace(/\.$/, "")).sort();
    if (!hosts.length || hosts.some((h) => ours.test(h))) return { ...z, servedElsewhere: null };
    const shown = hosts.join(", ");
    const why = `DNS for ${z.name} is answered by ${shown}, not ${dnsProviderLabel(provider)}, so a change made here is not seen until its nameservers point to ${dnsProviderLabel(provider)}.`;
    return { ...z, servedElsewhere: shown, note: z.note ? `${z.note} ${why}` : why };
  }));
}

/** The reason to show for a failure: a provider's refusal is already in words; anything else is not shown, only said. */
export const reasonOf = (e: unknown, provider: DnsProvider): string =>
  e instanceof DnsProviderError ? e.message : `${dnsProviderLabel(provider)} could not be asked.`;
