import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { brand } from "@onenomad/schema/brand";
import { githubAccountLogin } from "@onenomad/schema/entities/git-connection";
import { ApiException } from "@onenomad/schema/errors";
import { routes } from "@onenomad/schema/routes/registry";
import { authorize, type Principal } from "../auth/authorize.ts";
import { validationFailed } from "../http/errors.ts";
import type { Deps } from "../http/deps.ts";
import { doc } from "../http/pages/html.ts";
import { pageCsp, securityHeaders } from "../http/pages/register.ts";
import { resolvePrincipal } from "../http/principal.ts";
import { githubUrls } from "./client.ts";
import { beginManifest, callbackPath, completeManifest, recordInstallation, setupPath } from "./connect.ts";

// The three browser steps of the manifest flow. They answer with pages and redirects, not JSON, so they are not routes of the
// contract (see routes/github.ts). They need the owner's browser session: the cookie is SameSite=Lax, which GitHub's top-level redirects carry.
//   GET /github/connect                     a page that sends the manifest to GitHub (the dashboard's button will do the same from its own form)
//   GET /v1/github/manifest/callback        GitHub comes back here with `code` and `state`
//   GET /v1/github/setup                    GitHub comes back here after an install, with `installation_id`

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function registerGithubBrowserRoutes(app: FastifyInstance, deps: Deps): void {
  const html = (reply: FastifyReply, status: number, page: string, csp = pageCsp) =>
    securityHeaders(reply, "no-store", csp).code(status).type("text/html; charset=utf-8").send(page);

  // A refusal is a page a person can read, with the same words the API would give.
  const guard = (steps: (request: FastifyRequest, reply: FastifyReply, owner: Principal) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const principal = await resolvePrincipal(request, deps);
        if (principal?.kind !== "session") {
          // Signed out (or came in with a token): sign in, then come back to this very address.
          return securityHeaders(reply, "no-store").redirect(`/login?next=${encodeURIComponent(request.url)}`, 302);
        }
        await authorize(deps.db, principal, routes.githubManifestStart, { organisationId: principal.organisationId, projectId: null });
        return await steps(request, reply, principal);
      } catch (e) {
        if (!(e instanceof ApiException)) throw e;
        const { message, hint, status } = e.error;
        return html(reply, status, doc({ title: "Connect GitHub", main: `<h1>GitHub could not be connected</h1>\n<p class="notice">${escapeHtml(message)}</p>\n<p>${escapeHtml(hint)}</p>\n<p><a href="/">Back to ${brand.productName}</a></p>` }));
      }
    };

  app.get("/github/connect", guard(async (request, reply, owner) => {
    const q = z.object({ org: githubAccountLogin.optional() }).safeParse(request.query);
    if (!q.success) throw validationFailed([{ in: "query", path: "org", message: "A GitHub account name uses letters, digits and dashes." }]);
    const start = await beginManifest(deps, owner, q.data.org, { ip: request.ip });
    const page = doc({
      title: "Connect GitHub",
      script: "github-connect",
      main: `<h1>Connect GitHub</h1>
<p class="lede">This server registers its own GitHub App, so builds and deploys can read your repositories. GitHub asks you to confirm.</p>
<form id="manifest-form" method="post" action="${escapeHtml(start.postUrl)}">
<input type="hidden" name="${start.formField}" value="${escapeHtml(JSON.stringify(start.manifest))}">
<div class="actions"><button type="submit" class="primary">Continue to GitHub</button></div>
</form>`,
    });
    // The form goes to GitHub: this page's CSP names that one address besides this server.
    return html(reply, 200, page, pageCsp.replace("form-action 'self'", `form-action 'self' ${new URL(githubUrls(deps.config).web).origin}`));
  }));

  app.get(callbackPath, guard(async (request, reply, owner) => {
    const q = z.object({ code: z.string().min(1).max(200), state: z.string().min(1).max(200) }).safeParse(request.query);
    if (!q.success) throw validationFailed([{ in: "query", path: "code", message: "GitHub's answer needs a code and the state this server gave." }]);
    const { installUrl } = await completeManifest(deps, owner, q.data, { ip: request.ip });
    return securityHeaders(reply, "no-store").redirect(installUrl, 302);
  }));

  app.get(setupPath, guard(async (request, reply, owner) => {
    const q = z.object({ installation_id: z.coerce.number().int().positive() }).safeParse(request.query);
    if (!q.success) throw validationFailed([{ in: "query", path: "installation_id", message: "GitHub's answer needs the id of the installation." }]);
    await recordInstallation(deps, owner, q.data.installation_id, { ip: request.ip });
    return securityHeaders(reply, "no-store").redirect("/", 302);
  }));
}
