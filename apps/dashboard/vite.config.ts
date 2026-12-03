import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Built to dist/, which the server serves at / (apps/server/src/http/pages/dashboard.ts). No server rendering.
// `pnpm dev` proxies the API to a running server (ND_DEV_API, default http://127.0.0.1:3000). The server's cross-site
// check wants an Origin equal to its public address, so the proxy sends the target's own origin.
const api = process.env.ND_DEV_API ?? "http://127.0.0.1:3000";

export default defineConfig({
  resolve: {
    // @nomad-deploy/schema/ids imports randomBytes for newId, which the dashboard never calls.
    alias: { "node:crypto": fileURLToPath(new URL("./src/node-crypto.ts", import.meta.url)) },
  },
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0 },
  server: {
    proxy: { "/v1": { target: api, headers: { origin: new URL(api).origin } } },
  },
});
