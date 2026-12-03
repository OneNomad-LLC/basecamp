import type { FastifyRequest } from "fastify";
import { brand } from "@nomad-deploy/schema/brand";
import { principalFromSession, principalFromToken, type Principal } from "../auth/authorize.ts";
import { getSession } from "../auth/sessions.ts";
import { verifyToken } from "../auth/tokens.ts";
import type { Deps } from "./deps.ts";

const bearerPattern = /^Bearer\s+(\S+)\s*$/i;

/** The raw bearer value the request carries, if it looks like one of our tokens. */
export function bearerToken(request: FastifyRequest): string | null {
  const value = bearerPattern.exec(request.headers.authorization ?? "")?.[1];
  return value?.startsWith(brand.tokenPrefix) ? value : null;
}

/**
 * Who is calling, or null. A bearer token wins over a cookie: if one is present the cookie is ignored,
 * so a bad token is never rescued by a cookie. A credential that does not check out counts as none.
 */
export async function resolvePrincipal(request: FastifyRequest, deps: Deps): Promise<Principal | null> {
  const bearer = bearerToken(request);
  if (bearer) {
    const t = await verifyToken(deps.db, bearer);
    return t ? principalFromToken(t) : null;
  }
  const cookie = request.cookies[deps.config.cookie.name];
  if (!cookie) return null;
  const s = await getSession(deps.db, cookie);
  return s ? principalFromSession(s) : null;
}
