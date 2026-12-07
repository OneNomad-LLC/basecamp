import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { apiError } from "@onenomad/schema/errors";
import { routeList } from "@onenomad/schema/routes/registry";
import type { Deps } from "./deps.ts";
import { registerGithubBrowserRoutes } from "../github/browser.ts";
import { registerGithubWebhook } from "../github/webhooks.ts";
import { isRestoring } from "../backups/maintenance.ts";
import { sendError } from "./errors.ts";
import { createRegistrar } from "./handle.ts";
import { loadApiFiles } from "./load.ts";
import { registerMcp } from "../mcp/endpoint.ts";
import { registerPages } from "./pages/register.ts";
import { registerAskEndpoint } from "../domains/ask.ts";
import { registerGateEndpoint } from "../gate/endpoint.ts";
import { registerFirewallEndpoint } from "../firewall/endpoint.ts";
import { registerAnalyticsIntake } from "../analytics/intake.ts";
import { registerInsightsIntake } from "../insights/intake.ts";
import { registerProtectionPages } from "../protection/pages.ts";

declare module "fastify" {
  interface FastifyInstance {
    /** Operation ids that have a handler. */
    handledOperations: ReadonlySet<string>;
  }
}

export interface ServerOptions {
  /** The folder whose files register routes. Defaults to src/api. Tests point it at a temp folder. */
  apiDir?: string;
  logger?: FastifyServerOptions["logger"];
}

export const defaultApiDir = fileURLToPath(new URL("../api", import.meta.url));

/** Operation ids in the contract that no loaded file handles. */
export const unhandledRoutes = (app: FastifyInstance): string[] =>
  routeList.map((r) => r.operationId).filter((id) => !app.handledOperations.has(id));

export async function createServer(deps: Deps, options: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: deps.config.trustProxy,
    // Shutdown must not wait on open event streams.
    forceCloseConnections: true,
  });
  const handled = new Set<string>();
  app.decorate("handledOperations", handled);

  // The dashboard's host only (apps are their owners' own). Thirty days and nothing more: no includeSubDomains, no preload,
  // because the operator's domain, and what else lives under it, is not ours to commit for them.
  if (new URL(deps.config.publicBaseUrl).protocol === "https:") {
    app.addHook("onRequest", async (_request, reply) => { reply.header("strict-transport-security", "max-age=2592000"); });
  }

  // A whole-server restore is replacing the database and the key under this process (backups/maintenance.ts): serve nothing but the health check until it is started again.
  app.addHook("onRequest", async (request, reply) => {
    if (!deps.config.dataDir || !isRestoring(deps.config.dataDir) || request.url.startsWith("/v1/health")) return;
    return reply.code(503).header("retry-after", "60").send(apiError("internal", undefined, { message: "This server is being restored from a backup.", hint: "Wait a few minutes; it is started again when the restore is done." }));
  });

  app.setErrorHandler((error, request, reply) => sendError(request, reply, error));
  app.setNotFoundHandler((request, reply) => reply.code(404).send({
    ...apiError("not_found", undefined, {
      message: `There is no ${request.method} ${request.url.split("?")[0]} on this server.`,
      hint: "Check the path against the API reference. Paths start with /v1.",
    }),
  }));

  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: deps.config.maxUploadBytes, files: 1 } });

  const files = await loadApiFiles(options.apiDir ?? defaultApiDir, createRegistrar(app, deps, handled));
  app.log.info({ files }, "loaded api files");
  registerPages(app, deps);
  registerGithubBrowserRoutes(app, deps);
  registerGithubWebhook(app, deps);
  registerInsightsIntake(app, deps);
  registerAnalyticsIntake(app, deps);
  registerGateEndpoint(app, deps);
  registerAskEndpoint(app, deps);
  registerProtectionPages(app, deps);
  registerFirewallEndpoint(app, deps);
  registerMcp(app, deps);
  const missing = unhandledRoutes(app);
  if (missing.length) app.log.warn({ routes: missing }, `${missing.length} routes in the contract have no handler yet`);
  return app;
}
