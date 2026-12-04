import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@onenomad/sdk/client";
import { isNomadApiError } from "@onenomad/sdk/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { navigate } from "./router.tsx";

// The dashboard is a third client of the API, beside the CLI and agents: every screen calls it through the SDK, and the
// browser's session cookie (same origin) is the credential. No token is held here.

const signInPath = routes.authSignIn.path;

/** Sends a signed-out person to the sign-in page, keeping where they were. A wrong password on that page is not this. */
const sessionAwareFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
  if (res.status === 401 && path !== signInPath && location.pathname !== "/login") {
    // A wrong two-factor code is a 401 too, but the person is still signed in.
    const code = await res.clone().json().then((b: { code?: unknown }) => b.code, () => undefined);
    if (code === "two_factor_invalid" || code === "two_factor_required") return res;
    navigate(`/login?next=${encodeURIComponent(location.pathname + location.search)}`, { replace: true });
  }
  return res;
};

export const api = createClient({ baseUrl: location.origin, fetch: sessionAwareFetch, timeoutMs: 30_000 });

export interface Problem { message: string; hint?: string; code?: string }

/** What to show a person for any error: the API's message and hint as they are, or a plain line for anything else. */
export function problemOf(e: unknown): Problem {
  if (isNomadApiError(e)) return { message: e.error.message, hint: e.error.hint, code: e.code };
  if (e instanceof Error) return { message: e.message };
  return { message: String(e) };
}

/** The API's validation issues in one line (they never repeat a value), else the error as it is. */
export function validationProblem(e: unknown): Problem {
  const issues = isNomadApiError(e) ? e.detailFor("validation_failed")?.issues ?? [] : [];
  return issues.length ? { message: issues.map((i) => i.message).join(" ") } : problemOf(e);
}

export interface Loaded<T> { data: T | undefined; error: Problem | undefined; loading: boolean; reload: () => void }

/** Runs `load` on mount and whenever `deps` change. A later answer replaces an earlier one; a stale one is dropped. */
export function useLoad<T>(load: (signal: AbortSignal) => Promise<T>, deps: unknown[]): Loaded<T> {
  const [state, setState] = useState<{ data?: T; error?: Problem; loading: boolean }>({ loading: true });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const ac = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    loadRef.current(ac.signal).then(
      (data) => { if (!ac.signal.aborted) setState({ data, loading: false }); },
      (e: unknown) => { if (!ac.signal.aborted) setState((s) => ({ data: s.data, error: problemOf(e), loading: false })); },
    );
    return () => ac.abort();
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data: state.data, error: state.error, loading: state.loading, reload };
}
