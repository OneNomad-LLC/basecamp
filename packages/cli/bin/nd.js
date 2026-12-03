#!/usr/bin/env node
/* global process, AbortController, URL */
import { existsSync } from "node:fs";

// In a checkout `src/` exists and runs directly (Node strips the types). The published package ships no `src/`,
// only the compiled `dist/`, because Node will not strip types under node_modules. One check, no fallback.
const built = !existsSync(new URL("../src/main.ts", import.meta.url));
const { run } = await import(built ? "../dist/main.js" : "../src/main.ts");

// The only place that touches the process: Ctrl-C aborts running work, and the exit code is set (not forced)
// so output still flushes when it is piped.
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.exitCode = await run(process.argv.slice(2), { signal: abort.signal });
