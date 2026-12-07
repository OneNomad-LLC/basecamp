import cookie from "@fastify/cookie";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { clearSessionCookie, cookieSettings, setSessionCookie } from "./cookie.ts";
import type { Config } from "./deps.ts";

const configFor = (publicBaseUrl: string) => ({ cookie: cookieSettings(publicBaseUrl) }) as Config;

async function setCookieHeader(publicBaseUrl: string, clear = false): Promise<string> {
  const app = Fastify();
  await app.register(cookie);
  const config = configFor(publicBaseUrl);
  app.get("/", async (_req, reply) => {
    if (clear) clearSessionCookie(reply, config);
    else setSessionCookie(reply, config, "tok", new Date("2030-01-01T00:00:00Z"));
    return {};
  });
  const res = await app.inject({ method: "GET", url: "/" });
  await app.close();
  return String(res.headers["set-cookie"]);
}

describe("session cookie", () => {
  it("is HttpOnly, SameSite=Lax, and named from the brand", async () => {
    const header = await setCookieHeader("http://localhost:3000");
    expect(header).toMatch(/^camp_session=tok;/);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/");
    expect(header).not.toContain("Secure");
  });

  it("is Secure exactly when the public URL is https", async () => {
    expect(await setCookieHeader("https://deploy.example.com")).toContain("Secure");
  });

  it("carries the __Host- prefix over https, with what the prefix needs (Secure, Path=/, no Domain), so an app on a subdomain cannot set it", async () => {
    for (const clear of [false, true]) {
      const header = await setCookieHeader("https://deploy.example.com", clear);
      expect(header).toMatch(/^__Host-camp_session=/);
      expect(header).toContain("Secure");
      expect(header).toMatch(/Path=\/(;|$)/);
      expect(header).not.toMatch(/Domain=/i);
    }
    expect(cookieSettings("https://deploy.example.com").name).toBe("__Host-camp_session");
    expect(cookieSettings("http://203.0.113.10").name).toBe("camp_session"); // a browser refuses the prefix without Secure
  });

  it("is cleared with the same attributes", async () => {
    const header = await setCookieHeader("https://deploy.example.com", true);
    expect(header).toMatch(/^__Host-camp_session=;/);
    expect(header).toContain("Expires=Thu, 01 Jan 1970");
    expect(header).toContain("Secure");
  });
});
