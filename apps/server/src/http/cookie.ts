import type { FastifyReply } from "fastify";
import { sessionCookieName } from "@onenomad/schema/brand";
import type { Config } from "./deps.ts";

/**
 * Cookie settings for a public base URL: `Secure` exactly when it is https. Over https the name carries the `__Host-` prefix, which a browser accepts only from
 * the host itself (with Secure, Path=/ and no Domain, as `options` below gives): an app, one label below the dashboard's domain, cannot plant a session cookie
 * for it. Plain http cannot have the prefix, so it keeps the bare name.
 */
export const cookieSettings = (publicBaseUrl: string): Config["cookie"] => {
  const secure = new URL(publicBaseUrl).protocol === "https:";
  return { name: secure ? `__Host-${sessionCookieName}` : sessionCookieName, secure };
};

// No `domain` here, ever: the `__Host-` prefix forbids it, and a browser would then drop the cookie.
const options = (config: Config) =>
  ({ httpOnly: true, sameSite: "lax", secure: config.cookie.secure, path: "/" }) as const;

/** For the sign-in and setup endpoints. `token` is what createSession returned. */
export function setSessionCookie(reply: FastifyReply, config: Config, token: string, expiresAt: Date): void {
  reply.setCookie(config.cookie.name, token, { ...options(config), expires: expiresAt });
}

/** For sign-out. */
export function clearSessionCookie(reply: FastifyReply, config: Config): void {
  reply.clearCookie(config.cookie.name, options(config));
}
