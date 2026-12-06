import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply } from "fastify";
import { campfireSvg } from "@onenomad/schema/brand";
import { getSetupStatus } from "../../auth/setup.ts";
import type { Deps } from "../deps.ts";
import { resolvePrincipal } from "../principal.ts";
import { registerDashboard } from "./dashboard.ts";
import { ASSET_PREFIX, cliLoginPage, homePage, invitePage, loginPage, setupDonePage, setupNeededPage, setupPage } from "./html.ts";

// The plain setup, sign-in and approval pages (task 1.35). When the built dashboard is there (dashboard.ts), it answers / and
// /login instead; /setup and /cli-login stay plain.
// Routes: GET /, /setup, /invite, /login, /cli-login, and the scripts, stylesheet and favicon under /_plain/. None is under /v1.
// The scripts and stylesheet are real files in ./static, read once at start-up (a missing file stops the
// server starting). The HTML is built from strings in html.ts, because it needs the product name from brand.

const staticDir = fileURLToPath(new URL("./static/", import.meta.url));
const types: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };
const extensionOf = (name: string) => name.slice(name.lastIndexOf("."));

/** Same-origin only, no framing, nothing inline. `form-action 'self'` and `base-uri 'none'` close the form and <base> tricks. */
export const pageCsp =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export const securityHeaders = (reply: FastifyReply, cache: string, csp: string = pageCsp) => reply
  .header("content-security-policy", csp)
  .header("x-content-type-options", "nosniff")
  // same-origin, not no-referrer: under no-referrer Firefox sends `Origin: null` on same-origin POSTs (Fetch standard), which csrf.ts refuses. Nothing is sent to other sites either way.
  .header("referrer-policy", "same-origin")
  .header("cache-control", cache);

export function registerPages(app: FastifyInstance, deps: Deps): void {
  const assets = new Map<string, { type: string; body: string }>();
  for (const name of readdirSync(staticDir)) {
    const type = types[extensionOf(name)];
    if (type) assets.set(name, { type, body: readFileSync(`${staticDir}${name}`, "utf8") });
  }
  assets.set("favicon.svg", { type: "image/svg+xml", body: campfireSvg }); // the dashboard's index.html links here too

  const send = (reply: FastifyReply, html: string) =>
    securityHeaders(reply, "no-store").type("text/html; charset=utf-8").send(html);
  const redirect = (reply: FastifyReply, to: string) =>
    securityHeaders(reply, "no-store").redirect(to, 302);

  app.get(`${ASSET_PREFIX}/:file`, (request, reply) => {
    const asset = assets.get((request.params as { file: string }).file);
    if (!asset) return reply.callNotFound();
    // no-cache, not no-store: the browser may keep the file but must ask first, so an upgrade shows at once.
    return securityHeaders(reply, "no-cache").type(asset.type).send(asset.body);
  });

  app.get("/setup", async (_request, reply) => {
    const { needed } = await getSetupStatus(deps.db);
    return send(reply, needed ? setupPage() : setupDonePage());
  });

  // The invite link opens here, signed in or not: the page asks the API what the invite offers.
  app.get("/invite", (_request, reply) => send(reply, invitePage()));

  // Only a browser session counts here. A bearer header on a page request is ignored.
  const hasSession = async (request: Parameters<typeof resolvePrincipal>[0]) =>
    (await resolvePrincipal(request, deps))?.kind === "session";

  const dashboard = registerDashboard(app, deps.config.dashboardDir, { pageCsp, hasSession, headers: securityHeaders });

  app.get("/login", (_request, reply) => (dashboard ? dashboard.send(reply) : send(reply, loginPage())));

  app.get("/cli-login", async (request, reply) => {
    if (await hasSession(request)) return send(reply, cliLoginPage());
    const code = (request.query as { code?: unknown }).code;
    const back = typeof code === "string" ? `/cli-login?code=${encodeURIComponent(code)}` : "/cli-login";
    return redirect(reply, `/login?next=${encodeURIComponent(back)}`);
  });

  app.get("/", async (request, reply) => {
    if (await hasSession(request)) return dashboard ? dashboard.send(reply) : send(reply, homePage());
    const { needed } = await getSetupStatus(deps.db);
    return needed ? send(reply, setupNeededPage()) : redirect(reply, "/login");
  });
}
