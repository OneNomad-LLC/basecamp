import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// Built to dist/, which the server serves at / (apps/server/src/http/pages/dashboard.ts). No server rendering.
// `pnpm dev` proxies the API to a running server (CAMP_DEV_API, default http://127.0.0.1:3000). The server's cross-site
// check wants an Origin equal to its public address, so the proxy sends the target's own origin.
const api = process.env.CAMP_DEV_API ?? "http://127.0.0.1:3000";

export default defineConfig({
  resolve: {
    // @onenomad/schema/ids imports randomBytes for newId, which the dashboard never calls.
    alias: { "node:crypto": fileURLToPath(new URL("./src/node-crypto.ts", import.meta.url)) },
  },
  build: {
    outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0,
    // Screens load on demand (main.tsx); React and the API layer (the SDK, the contract's zod schemas) are chunks of their own,
    // so a change to a screen does not make the browser fetch them again.
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Module ids always use forward slashes, on Windows too.
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
          if (/\/node_modules\/zod\/|\/packages\/(schema|sdk)\//.test(id)) return "api";
        },
      },
    },
  },
  server: {
    proxy: { "/v1": { target: api, headers: { origin: new URL(api).origin } }, "/_plain": { target: api } }, // /_plain: the favicon
  },
});
