# The Nomad Deploy server image. Build it from the repository root:
#   docker build -f apps/server/Dockerfile -t nomad-server:local .
#
# The server runs straight from its TypeScript sources on Node's type stripping, which Node refuses for
# files under node_modules. So the workspace packages stay pnpm workspace links (real path packages/schema,
# outside node_modules), exactly as in the repository, and nothing is copied into node_modules.
FROM node:24.23.0-bookworm-slim

RUN npm install --global --no-fund --no-audit pnpm@10.34.6

WORKDIR /app
# Manifests first, so the install layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schema/package.json packages/schema/package.json
COPY apps/server/package.json apps/server/package.json
RUN pnpm install --frozen-lockfile --prod --filter "@nomad-deploy/server..." \
 && pnpm store prune

COPY packages/schema/src packages/schema/src
COPY apps/server/src apps/server/src

# nd-admin runs `node src/admin/cli.ts` in this directory (install/nd-admin).
WORKDIR /app/apps/server
ENV NODE_ENV=production \
    ND_HOST=0.0.0.0 \
    ND_PORT=3000

# Runs as root on purpose: the server owns the Docker socket (it builds and starts app containers), which
# is root-equivalent on the host whatever user it runs as.
# The health route answers 200 with status "degraded" when a part fails, so a 2xx is not enough: the database check must
# be "ok". The proxy check is left out on purpose: Caddy restarting must not make the server flap.
# Tested in apps/server/test/image-healthcheck.test.ts.
HEALTHCHECK --interval=10s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.ND_PORT||3000)+'/v1/health').then(r=>r.json()).then(b=>process.exit(b&&b.checks&&b.checks.database==='ok'?0:1),()=>process.exit(1))"]

EXPOSE 3000
CMD ["node", "src/main.ts"]
