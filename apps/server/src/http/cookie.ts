import type { FastifyReply } from "fastify";
import { brand } from "@nomad-deploy/schema/brand";
import type { Config } from "./deps.ts";

/** Cookie settings for a public base URL: `Secure` exactly when it is https. */
export const cookieSettings = (publicBaseUrl: string): Config["cookie"] => ({
  name: `${brand.cliCommand}_session`,
  secure: new URL(publicBaseUrl).protocol === "https:",
});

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
