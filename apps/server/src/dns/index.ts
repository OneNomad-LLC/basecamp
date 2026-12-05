import { dnsCredentialsInputSchema, dnsProviderLabel, type DnsCredentialsInput, type DnsProvider } from "@onenomad/schema/entities/dns";
import { decrypt } from "../crypto.ts";
import { DnsProviderError, type DnsAdapter, type DnsAdapterOptions } from "./adapter.ts";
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

/** The reason to show for a failure: a provider's refusal is already in words; anything else is not shown, only said. */
export const reasonOf = (e: unknown, provider: DnsProvider): string =>
  e instanceof DnsProviderError ? e.message : `${dnsProviderLabel(provider)} could not be asked.`;
