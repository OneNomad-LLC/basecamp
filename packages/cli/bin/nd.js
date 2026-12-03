#!/usr/bin/env node
/* global process, AbortController */
import { run } from "../src/main.ts";

// The only place that touches the process: Ctrl-C aborts running work, and the exit code is set (not forced)
// so output still flushes when it is piped.
const abort = new AbortController();
process.once("SIGINT", () => abort.abort());
process.exitCode = await run(process.argv.slice(2), { signal: abort.signal });
