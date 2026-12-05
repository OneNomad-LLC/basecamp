import { wildcardOf } from "@onenomad/schema/entities/domain";

/**
 * A host's entry in a map keyed by name: its own, else its wildcard's (`shop.example.com` falls back to `*.example.com`). An exact domain therefore wins over the wildcard that covers it,
 * and a name under a wildcard is that domain's app for the gate's checks, the firewall and the host lookups of the metrics and analytics.
 * shortcut: a host with an exact domain of its own that has no entry (no policy) still takes its wildcard's, which can only be stricter; upgrade if that matters.
 */
export function byHost<T>(entries: ReadonlyMap<string, T>, host: string): T | undefined {
  const own = entries.get(host);
  if (own !== undefined) return own;
  const wildcard = wildcardOf(host);
  return wildcard ? entries.get(wildcard) : undefined;
}
