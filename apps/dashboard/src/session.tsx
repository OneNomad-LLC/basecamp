import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { User } from "@nomad-deploy/schema/entities/user";
import { api } from "./api.ts";

// Who is signed in, and the names of the tokens their deployments were made with. The API's actors carry ids only
// (a deployment's createdBy is { type: "token", tokenId, userId }), so names come from the token list: everyone's for
// the owner, your own otherwise. A person other than you shows as a short id: there is no endpoint that lists users.

export interface Session {
  user: User;
  tokenNames: Map<string, string>;
  userEmails: Map<string, string>;
  refreshTokens: () => void;
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

export function SessionProvider({ user, children }: { user: User; children: ReactNode }) {
  const [names, setNames] = useState<{ tokens: Map<string, string>; users: Map<string, string> }>({ tokens: new Map(), users: new Map([[user.id, user.email]]) });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      const tokens = new Map<string, string>();
      const users = new Map([[user.id, user.email]]);
      let cursor: string | undefined;
      // shortcut: reads at most 5 pages (500 tokens) for names; past that, ids show instead.
      for (let page = 0; page < 5; page++) {
        const res = await api.tokensList({ query: { limit: 100, cursor, everyone: user.isOwner || undefined }, signal: ac.signal });
        for (const t of res.items) { tokens.set(t.id, t.name); users.set(t.owner.id, t.owner.email); }
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      if (!ac.signal.aborted) setNames({ tokens, users });
    })().catch(() => { /* names are a nicety: ids show instead */ });
    return () => ac.abort();
  }, [user.id, user.isOwner, user.email, tick]);
  return (
    <SessionContext.Provider value={{ user, tokenNames: names.tokens, userEmails: names.users, refreshTokens: () => setTick((t) => t + 1) }}>
      {children}
    </SessionContext.Provider>
  );
}
