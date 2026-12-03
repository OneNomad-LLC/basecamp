import { createContext, useContext, type ReactNode } from "react";
import type { User } from "@nomad-deploy/schema/entities/user";

// Who is signed in, and the organisation's name for the sidebar (both from authMe).

export interface Session {
  user: User;
  organisation: { id: string; name: string };
}

const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession outside SessionProvider");
  return s;
}

export function SessionProvider({ session, children }: { session: Session; children: ReactNode }) {
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}
