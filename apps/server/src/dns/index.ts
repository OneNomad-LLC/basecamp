import { dnsCredentialsInputSchema, dnsProviderNames, type DnsCredentialsInput } from "@onenomad/schema/entities/dns";
import { decrypt } from "../crypto.ts";
import { DnsProviderError, type DnsAdapter, type DnsAdapterOptions } from "./adapter.ts";
import { CloudflareAdapter } from "./cloudflare.ts";
import { DigitalOceanAdapter } from "./digitalocean.ts";
import { PorkbunAdapter } from "./porkbun.ts";

export const adapterFor = (c: DnsCredentialsInput, o: DnsAdapterOptions = {}): DnsAdapter =>
  c.provider === "digitalocean" ? new DigitalOceanAdapter(c.token, o) : c.provider === "cloudflare" ? new CloudflareAdapter(c.token, o) : new PorkbunAdapter(c.apiKey, c.secretKey, o);

/** What a stored connection holds: the credentials as JSON, encrypted with the install key. */
export const readCredentials = (stored: string, key: Buffer): DnsCredentialsInput => dnsCredentialsInputSchema.parse(JSON.parse(decrypt(stored, key)));

/** The reason to show for a failure: a provider's refusal is already in words; anything else is not shown, only said. */
export const reasonOf = (e: unknown, provider: keyof typeof dnsProviderNames): string =>
  e instanceof DnsProviderError ? e.message : `${dnsProviderNames[provider]} could not be asked.`;
