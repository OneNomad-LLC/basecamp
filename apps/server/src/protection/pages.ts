import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { brand, faviconHref } from "@onenomad/schema/brand";
import { ApiException } from "@onenomad/schema/errors";
import { loadMemberRole } from "../auth/authorize.ts";
import { verifyPassword } from "../auth/password.ts";
import { policyOf, setProtectionContext, type HostPolicy } from "../gate/protection.ts";
import type { Deps } from "../http/deps.ts";
import { createRateLimiter } from "../http/ratelimit.ts";
import { resolvePrincipal } from "../http/principal.ts";
import { hostName } from "../metrics/parse.ts";
import { COOKIE_NAME, cookieTtlMs, createCodeBook, deriveProtectionKey, fingerprintOf, safeReturnPath, signToken } from "./sign.ts";

// Deployment protection's pages (task 10.2). Two places, neither part of the API contract:
//   the dashboard's address     GET /protection/hop                          where a visitor to a protected address signs in (as a member) and is sent back with a one-time code
//   every app address           GET /_basecamp/protection/callback           takes the code, sets the host-only cookie, sends the visitor on to the page they asked for
//                               GET, POST /_basecamp/protection/password     the shared-password page (Caddy sends /_basecamp/* to the server and never gates it)
// A page that is not for a protected address of the right kind answers 404, so a name that is not protected learns nothing.

const ATTEMPTS = { max: 10, windowMs: 15 * 60_000 };

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
/** The red exclamation point (lucide circle-alert): errors are never an X. */
const alertIcon = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/></svg>`;
const css = `body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#faf9f7;color:#1c1917}
@media(prefers-color-scheme:dark){body{background:#1c1917;color:#f5f5f4}input{background:#292524;color:inherit;border-color:#57534e}}
main{width:min(26rem,calc(100vw - 2rem));padding:2rem 0}.brand{font-weight:600;letter-spacing:.02em;margin:0 0 1.5rem;color:#c2410c}h1{font-size:1.4rem;margin:0 0 .5rem}p{margin:.5rem 0}
label{display:block;font-weight:600;margin:1.25rem 0 .35rem}input[type=password]{box-sizing:border-box;width:100%;padding:.6rem .75rem;border:1px solid #a8a29e;border-radius:.5rem;font:inherit}
button{margin-top:1rem;padding:.6rem 1.1rem;border:0;border-radius:.5rem;background:#c2410c;color:#fff;font:inherit;font-weight:600;cursor:pointer}
.error{display:flex;gap:.5rem;align-items:flex-start;margin-top:.75rem;color:#dc2626}.error svg{flex:none;margin-top:.25rem}.muted{opacity:.75;font-size:.9rem}`;
const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"; // data: for the favicon

const page = (title: string, body: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)} - ${brand.productName}</title><link rel="icon" type="image/svg+xml" href="${faviconHref}"><style>${css}</style></head>
<body><main><p class="brand">${brand.productName}</p>${body}</main></body></html>
`;

const passwordForm = (to: string, error?: string): string => page("Password required", `<h1>This address is protected</h1>
<p>Enter the password to continue.</p>
<form method="post" action="/_basecamp/protection/password">
<input type="hidden" name="to" value="${escapeHtml(to)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus maxlength="256">
${error ? `<p class="error" role="alert">${alertIcon}<span>${escapeHtml(error)}</span></p>` : ""}
<button type="submit">Continue</button>
</form>`);

const notice = (title: string, message: string, error = true): string => page(title, `<h1>${escapeHtml(title)}</h1><p class="${error ? "error" : "muted"}" ${error ? 'role="alert"' : ""}>${error ? alertIcon : ""}<span>${escapeHtml(message)}</span></p>`);

export function registerProtectionPages(server: FastifyInstance, deps: Deps): void {
  const key = deriveProtectionKey(deps.key);
  const codes = createCodeBook(key);
  setProtectionContext({ key, dashboardUrl: deps.config.publicBaseUrl, clock: deps.clock, codes });
  const attempts = createRateLimiter(() => deps.clock());

  // An app's address is its owner's, so the dashboard's HSTS is not ours to say there; a sign-in is never cached, and the code in a callback's address never leaves in a Referer.
  const send = (reply: FastifyReply, status: number, html: string) =>
    reply.removeHeader("strict-transport-security").code(status).header("cache-control", "no-store").header("content-security-policy", csp).header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer").type("text/html; charset=utf-8").send(html);
  const hostOf = (request: FastifyRequest): string => hostName(request.headers.host ?? "");

  const letIn = (request: FastifyRequest, reply: FastifyReply, policy: HostPolicy, host: string, to: string) => {
    const now = deps.clock().getTime();
    const token = signToken(key, { t: "c", h: host, p: policy.projectId, f: fingerprintOf(key, policy.method, policy.passwordHash), e: now + cookieTtlMs(policy.method) });
    // No `domain`: the cookie belongs to this address alone, so one app's cookie never reaches another's.
    reply.setCookie(COOKIE_NAME, token, { httpOnly: true, sameSite: "lax", secure: request.protocol === "https", path: "/", expires: new Date(now + cookieTtlMs(policy.method)) });
    return reply.removeHeader("strict-transport-security").header("cache-control", "no-store").header("referrer-policy", "no-referrer").redirect(to, 302);
  };

  // Where a visitor to a protected address (sign-in method) signs in. They must be a member of the project (the owner counts), and the address must really be a protected one
  // of that kind, so this page cannot be used to send a code to any other site.
  server.get("/protection/hop", async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const host = hostName(q.host ?? "");
    const policy = policyOf(host);
    if (!policy || policy.method !== "signin") return send(reply, 404, notice("Nothing to sign in to", "This address is not protected by sign-in."));
    const principal = await resolvePrincipal(request, deps);
    if (principal?.kind !== "session") return reply.removeHeader("strict-transport-security").header("cache-control", "no-store").redirect(`/login?next=${encodeURIComponent(request.url)}`, 302);
    const member = principal.organisationId === policy.organisationId && (principal.isOwner || (await loadMemberRole(deps.db, principal, policy.projectId)) !== null);
    if (!member) return send(reply, 403, notice("You do not have access", `This address belongs to the project ${policy.projectSlug}, and the account you are signed in with is not a member of it. Ask a project admin to add you, or sign in with another account.`));
    const code = codes.issue({ host, projectId: policy.projectId, userId: principal.userId }, deps.clock().getTime());
    const scheme = q.scheme === "https" ? "https" : "http";
    return reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer").redirect(`${scheme}://${host}/_basecamp/protection/callback?code=${encodeURIComponent(code)}&to=${encodeURIComponent(safeReturnPath(q.to))}`, 302);
  });

  server.get("/_basecamp/protection/callback", async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const host = hostOf(request);
    const policy = policyOf(host);
    if (!policy || policy.method !== "signin") return send(reply, 404, notice("Nothing to sign in to", "This address is not protected by sign-in."));
    const subject = q.code ? codes.redeem(q.code, host, deps.clock().getTime()) : null;
    if (!subject || subject.projectId !== policy.projectId) return send(reply, 403, notice("That sign-in link did not work", "It is used up or has expired. Open the address again to sign in."));
    return letIn(request, reply, policy, host, safeReturnPath(q.to));
  });

  // The password page takes a form post, so it reads a urlencoded body in a scope of its own (the API takes JSON only).
  void server.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 4096 }, (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

    scope.get("/_basecamp/protection/password", async (request, reply) => {
      const policy = policyOf(hostOf(request));
      if (!policy || policy.method !== "password") return send(reply, 404, notice("Nothing to unlock", "This address is not protected by a password."));
      return send(reply, 200, passwordForm(safeReturnPath((request.query as { to?: string }).to)));
    });

    scope.post("/_basecamp/protection/password", async (request, reply) => {
      const host = hostOf(request);
      const policy = policyOf(host);
      if (!policy || policy.method !== "password" || !policy.passwordHash) return send(reply, 404, notice("Nothing to unlock", "This address is not protected by a password."));
      const body = (request.body ?? {}) as { password?: unknown; to?: unknown };
      const to = safeReturnPath(typeof body.to === "string" ? body.to : undefined);
      try {
        attempts.peek({ key: `${request.ip}|${policy.projectId}`, ...ATTEMPTS }); // only failed passwords count: a shared address does not lock out after ten good sign-ins
      } catch (e) {
        if (!(e instanceof ApiException)) throw e;
        const wait = (e.error as { detail?: { retryAfterSeconds?: number } }).detail?.retryAfterSeconds ?? 60;
        reply.header("retry-after", String(wait));
        return send(reply, 429, passwordForm(to, `Too many attempts. Wait ${Math.ceil(wait / 60)} minute${wait > 60 ? "s" : ""} and try again.`));
      }
      const given = typeof body.password === "string" ? body.password : "";
      if (!given || given.length > 256 || !(await verifyPassword(given, policy.passwordHash))) {
        try { attempts({ key: `${request.ip}|${policy.projectId}`, ...ATTEMPTS }); } catch (e) { if (!(e instanceof ApiException)) throw e; } // the failure that fills the window is still answered as a wrong password
        return send(reply, 401, passwordForm(to, "That password is not right."));
      }
      return letIn(request, reply, policy, host, to);
    });
  });
}
