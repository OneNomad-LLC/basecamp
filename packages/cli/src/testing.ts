import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Client } from "@nomad-deploy/sdk/client";
import { run, type RunDeps } from "./main.ts";

// Test helpers for the CLI and for command tests. Import with `../testing.ts` from a command's test.

export interface Result {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout parsed as the one JSON document. Throws if stdout is not exactly one JSON document. */
  json<T = unknown>(): T;
  /** stdout parsed as JSON lines. */
  lines<T = unknown>(): T[];
}

export interface RunOptions extends Omit<RunDeps, "stdout" | "stderr"> {
  /** Merged over a base environment that points the config folder at a fresh temp folder and sets no token or server. */
  env?: Record<string, string | undefined>;
  /** A fake SDK client. Only the methods your command calls need to exist. */
  client?: Partial<Record<keyof Client, unknown>>;
  /** Pretend stdout is a terminal. */
  tty?: boolean;
  stdinText?: string;
}

const tempDirs: string[] = [];
export const makeTempDir = (prefix = "nd-cli-"): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
/** Call from `afterAll`/`afterEach` to remove temp folders made by `makeTempDir` and `runCli`. */
export const cleanTempDirs = (): void => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
};

/** Run the CLI in-process with captured output. `argv` excludes the program name: `runCli(["version", "--json"])`. */
export async function runCli(argv: string[], options: RunOptions = {}): Promise<Result> {
  let stdout = "";
  let stderr = "";
  const stdin = new PassThrough();
  const { env, client, tty, stdinText, ...rest } = options;
  stdin.end(stdinText ?? "");
  const code = await run(argv, {
    stdout: { write: (s) => ((stdout += s), true), isTTY: tty ?? false },
    stderr: { write: (s) => ((stderr += s), true), isTTY: false },
    stdin,
    env: { ND_CONFIG_DIR: makeTempDir(), ...env },
    ...(client && { createClient: () => client as unknown as Client }),
    ...rest,
  });
  return {
    code,
    stdout,
    stderr,
    json: <T>() => JSON.parse(stdout) as T,
    lines: <T>() => stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as T),
  };
}

export type FakeHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** A tiny in-process HTTP server for tests that go through the real SDK. Call `close()` when done. */
export async function startFakeServer(handler: FakeHandler): Promise<{ url: string; close(): Promise<void>; requests: Array<{ method: string; url: string; authorization: string | undefined }> }> {
  const requests: Array<{ method: string; url: string; authorization: string | undefined }> = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization });
    void Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

export const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
