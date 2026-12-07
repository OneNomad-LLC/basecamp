import { wildcardOf } from "@onenomad/schema/entities/domain";

/**
 * A host's entry in a map keyed by name: its own, else its wildcard's (`shop.example.com` falls back to `*.example.com`). The wildcard is used only for a host that has no domain of its own:
 * an exact domain belongs to the app it was added to, so the loaders give every exact domain an entry, `null` where its app has no policy there, and a `null` is an answer (nothing
 * applies), never a reason to look at another app's wildcard. A name under a wildcard with no domain of its own is that wildcard's app for the gate's checks, the firewall and the
 * host lookups of the metrics and analytics.
 */
export function byHost<T>(entries: ReadonlyMap<string, T | null>, host: string): T | undefined {
  if (entries.has(host)) return entries.get(host) ?? undefined;
  const wildcard = wildcardOf(host);
  return wildcard ? entries.get(wildcard) ?? undefined : undefined;
}
