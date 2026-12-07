import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

// The React dashboard (apps/dashboard), built to static files and served by this process: no other web server, no server
// rendering. It replaces the plain landing page at / and the plain sign-in page; /setup and /cli-login stay plain pages.
// Files are read once at start-up. A folder without index.html means no dashboard: the plain pages answer instead.

/** The plain pages' policy plus the two things the dashboard's stylesheet needs: its font files and its data: SVG masks. */
// GitHub avatars on the import screens: `github.com/<login>.png` redirects to avatars.githubusercontent.com. Images only.
export const dashboardCspFrom = (pageCsp: string) =>
  `${pageCsp.replace("img-src 'self'", "img-src 'self' data: https://github.com https://avatars.githubusercontent.com")}; font-src 'self'`;

/** Paths the dashboard answers in the browser (apps/dashboard/src/main.tsx); everything else is the server's. */
export const spaPaths = ["/variables", "/domains", "/storage", "/storage/*", "/flags", "/observability", "/speed-insights", "/analytics", "/log-drains", "/dns", "/dns/*", "/tokens", "/activity", "/docs", "/docs/*", "/projects", "/projects/*", "/settings", "/account", "/account/*", "/new", "/new/*"];

const types: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".woff2": "font/woff2", ".svg": "image/svg+xml", ".png": "image/png",
};

export interface Dashboard {
  /** Sends index.html. */
  send(reply: FastifyReply): FastifyReply;
}

export function loadDashboard(dir: string | undefined): { index: string; assets: Map<string, { type: string; body: Buffer }> } | null {
  if (!dir || !existsSync(join(dir, "index.html"))) return null;
  const assets = new Map<string, { type: string; body: Buffer }>();
  const assetDir = join(dir, "assets");
  if (existsSync(assetDir)) {
    for (const name of readdirSync(assetDir)) {
      const type = types[name.slice(name.lastIndexOf("."))];
      if (type) assets.set(name, { type, body: readFileSync(join(assetDir, name)) });
    }
  }
  return { index: readFileSync(join(dir, "index.html"), "utf8"), assets };
}

export function registerDashboard(
  app: FastifyInstance,
  dir: string | undefined,
  opts: { pageCsp: string; hasSession: (request: FastifyRequest) => Promise<boolean>; headers: (reply: FastifyReply, cache: string) => FastifyReply },
): Dashboard | null {
  const built = loadDashboard(dir);
  if (!built) return null;
  const dashboardCsp = dashboardCspFrom(opts.pageCsp);
  const send = (reply: FastifyReply) => opts.headers(reply, "no-store").header("content-security-policy", dashboardCsp).type("text/html; charset=utf-8").send(built.index);

  app.get("/assets/:file", (request, reply) => {
    const asset = built.assets.get((request.params as { file: string }).file);
    if (!asset) return reply.callNotFound();
    // Vite puts a content hash in every name, so a file never changes under its name.
    return opts.headers(reply, "public, max-age=31536000, immutable").header("content-security-policy", dashboardCsp).type(asset.type).send(asset.body);
  });

  for (const path of spaPaths) {
    app.get(path, async (request, reply) => {
      if (await opts.hasSession(request)) return send(reply);
      return opts.headers(reply, "no-store").redirect(`/login?next=${encodeURIComponent(request.url)}`, 302);
    });
  }
  return { send };
}
