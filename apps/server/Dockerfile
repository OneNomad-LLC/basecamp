# The Nomad Basecamp server image. Build it from the repository root:
#   docker build -f apps/server/Dockerfile -t nomad-server:local .
#
# The server runs straight from its TypeScript sources on Node's type stripping, which Node refuses for
# files under node_modules. So the workspace packages stay pnpm workspace links (real path packages/schema,
# outside node_modules), exactly as in the repository, and nothing is copied into node_modules.
# Pinned by tag and by digest: the tag says which version, the digest makes the build get exactly these bytes. To move to a
# newer Node, change both (docker pull the new tag, then docker image inspect it for its digest).
# The dashboard (apps/dashboard) is built to static files in a stage of its own; only its dist/ reaches the image, so Vite and
# React's build tooling never ship. The server serves it at / (src/http/pages/dashboard.ts).
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS dashboard
RUN npm install --global --no-fund --no-audit pnpm@10.34.6 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schema/package.json packages/schema/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY apps/dashboard/package.json apps/dashboard/package.json
RUN pnpm install --frozen-lockfile --filter "@onenomad/dashboard..." --store-dir /tmp/pnpm-store && rm -rf /tmp/pnpm-store
# The tokens and fonts come straight from the approved design (design/tokens.css, design/prototype/fonts).
COPY tsconfig.base.json ./
COPY design/tokens.css design/tokens.css
COPY design/prototype/fonts design/prototype/fonts
COPY packages/schema/src packages/schema/src
COPY packages/sdk/src packages/sdk/src
COPY apps/dashboard apps/dashboard
RUN pnpm --filter @onenomad/dashboard build

FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

RUN npm install --global --no-fund --no-audit pnpm@10.34.6 && npm cache clean --force

WORKDIR /app
# Manifests first, so the install layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schema/package.json packages/schema/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY apps/server/package.json apps/server/package.json
# The package store lives outside the image's data and is removed in the same step, so no copy of every package stays in a layer.
RUN pnpm install --frozen-lockfile --prod --filter "@onenomad/server..." --store-dir /tmp/pnpm-store \
 && rm -rf /tmp/pnpm-store

COPY packages/schema/src packages/schema/src
COPY packages/sdk/src packages/sdk/src
COPY packages/mcp/src packages/mcp/src
COPY apps/server/src apps/server/src
COPY --from=dashboard /app/apps/dashboard/dist apps/dashboard/dist

# camp-admin runs `node src/admin/cli.ts` in this directory (install/camp-admin).
WORKDIR /app/apps/server
# The product version this image is (install.sh passes the checkout's root package.json version, or the one given to --version).
# Empty means the server reads its own package.json. Last, so a new version rebuilds nothing before this point.
ARG CAMP_VERSION=
LABEL com.nomad-deploy.version=$CAMP_VERSION
ENV CAMP_VERSION=$CAMP_VERSION \
    NODE_ENV=production \
    CAMP_HOST=0.0.0.0 \
    CAMP_PORT=3000

# Runs as root on purpose: the server owns the Docker socket (it builds and starts app containers), which
# is root-equivalent on the host whatever user it runs as.
# The health route answers 200 with status "degraded" when a part fails, so a 2xx is not enough: the database check must
# be "ok". The proxy check is left out on purpose: Caddy restarting must not make the server flap.
# Tested in apps/server/test/image-healthcheck.test.ts.
HEALTHCHECK --interval=10s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.CAMP_PORT||3000)+'/v1/health').then(r=>r.json()).then(b=>process.exit(b&&b.checks&&b.checks.database==='ok'?0:1),()=>process.exit(1))"]

EXPOSE 3000
CMD ["node", "src/main.ts"]
