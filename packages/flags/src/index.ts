import { evaluateFlag, type FlagContext, type FlagDefinition } from "@onenomad/schema/flags/evaluate";

export type { FlagContext } from "@onenomad/schema/flags/evaluate";

export interface FlagsOptions {
  /** The definitions address. Default: `CAMP_FLAGS_URL`, which Basecamp puts into the app at deploy. */
  url?: string;
  /** The app's read-only flags token. Default: `CAMP_FLAGS_TOKEN`. */
  token?: string;
  /** How often to look for changes, in milliseconds. Default 5000. */
  refreshMs?: number;
  /** How long one request may take. Default 3000. */
  timeoutMs?: number;
  /** For tests or a runtime with its own fetch. */
  fetch?: typeof fetch;
  /** Told about every failed refresh, and once when `CAMP_FLAGS_URL` or `CAMP_FLAGS_TOKEN` is missing. The SDK keeps working on the last good definitions (or the fallbacks) either way. */
  onError?: (error: Error) => void;
}

export interface Flags {
  /**
   * The value of a flag for this context, or `fallback` when the flag is unknown, is not the fallback's type, or the server has never answered.
   * The first call waits for the first load (at most `timeoutMs`); after that it is a local computation.
   */
  get<T>(slug: string, context: FlagContext, fallback: T): Promise<T>;
  /** Asks the server now. Resolves whether or not it worked: a failure keeps the last good definitions. */
  refresh(): Promise<void>;
  /** Stops the periodic refresh. */
  close(): void;
}

const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

export function createFlags(options: FlagsOptions = {}): Flags {
  const env = typeof process === "undefined" ? {} : process.env;
  const url = options.url ?? env.CAMP_FLAGS_URL;
  const token = options.token ?? env.CAMP_FLAGS_TOKEN;
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  let defs = new Map<string, FlagDefinition>();
  let etag: string | null = null;
  let inflight: Promise<void> | null = null;

  async function load(url: string, token: string): Promise<void> {
    try {
      const res = await doFetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(etag ? { "if-none-match": etag } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 304) return;
      if (!res.ok) throw new Error(`The flags server answered ${res.status}.`);
      const body = (await res.json()) as { flags?: FlagDefinition[] };
      if (!Array.isArray(body.flags)) throw new Error("The flags server's answer has no flags list.");
      defs = new Map(body.flags.map((f) => [f.slug, f]));
      etag = res.headers.get("etag");
    } catch (e) {
      options.onError?.(e instanceof Error ? e : new Error(String(e)));
    }
  }
  // Not configured (not deployed by Basecamp, or an old deploy): every flag answers its fallback. Said once, here, and never again.
  if (!url || !token) options.onError?.(new Error(`The flags SDK is not configured: ${[url ? "" : "CAMP_FLAGS_URL", token ? "" : "CAMP_FLAGS_TOKEN"].filter(Boolean).join(" and ")} is not set, so every flag answers its fallback.`));
  const refresh = (): Promise<void> => {
    if (!url || !token) return Promise.resolve();
    inflight ??= load(url, token).finally(() => { inflight = null; });
    return inflight;
  };

  const first = refresh();
  const timer = url && token ? setInterval(() => void refresh(), options.refreshMs ?? 5000) : null;
  // A timer must not keep a script or a serverless worker alive.
  (timer as { unref?: () => void } | null)?.unref?.();

  return {
    async get<T>(slug: string, context: FlagContext, fallback: T): Promise<T> {
      await first;
      const def = defs.get(slug);
      if (!def) return fallback;
      const r = evaluateFlag(def, context);
      if (r.reason === "error") return fallback;
      // The caller's fallback fixes the type it expects: a flag of another type is not handed over as that type.
      if (def.type !== "json" && typeOf(r.value) !== typeOf(fallback)) return fallback;
      return r.value as T;
    },
    refresh,
    close: () => { if (timer) clearInterval(timer); },
  };
}
