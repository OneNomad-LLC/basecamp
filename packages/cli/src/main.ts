import { readdirSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brand } from "@onenomad/schema/brand";
import { createClient, type Client, type ClientOptions } from "@onenomad/sdk/client";
import {
  isNomadApiError, isNomadContractError, isNomadInvalidTokenError, isNomadInvalidUrlError, isNomadNetworkError, isNomadRedirectError, isNomadTimeoutError, isNomadUnexpectedResponseError,
} from "@onenomad/sdk/errors";
import { Command, CommanderError } from "commander";
import {
  configDir, createConfigStore, envNames, legacyConfigDir, resolveSettings, withLegacyEnv, type ConfigStore, type Settings,
} from "./config.ts";
import {
  CliError, exitCodeForApiError, exitCodeMeanings, exitCodes, noServer, notSignedIn, usageError, type ExitCode,
} from "./errors.ts";
import { createOutput, type ErrorReport, type Io, type Output } from "./output.ts";

// The shell: global flags, command loading, error printing and exit codes. `run` returns the exit code and never calls process.exit, except that a closed output pipe ends the process quietly (see endQuietlyWhenClosed);
// bin/camp.js passes its return value to the operating system. Everything it touches is injected, so tests run
// the whole CLI in-process.
//
// HOW TO WRITE A COMMAND: add ONE file under src/commands/. Its default export receives the commander program
// and the context. Touch `ctx` only inside the action, never while registering: flags are parsed after that.
//
//   import type { Command } from "commander";
//   import type { Context } from "../main.ts";
//
//   export default function register(program: Command, ctx: Context): void {
//     program
//       .command("things")
//       .description("List the things in the current project")
//       .option("--limit <n>", "how many to show", "20")
//       .action(async (opts: { limit: string }) => {
//         const nd = ctx.client();                       // needs a login; throws "not signed in" for you
//         const page = await nd.projectsList({ query: { limit: Number(opts.limit) } });
//         ctx.out.list(page.items, [{ key: "id", header: "ID" }, { key: "name", header: "NAME" }], { empty: "No things yet." });
//       });
//   }
//
// See packages/cli/src/commands/version.ts for a complete small command.

export type { Command };
export type { Client, Io, Output, Settings, ConfigStore };

/** The global flags, parsed once by the shell. Commands read them from `ctx`, never declare their own copies. */
export interface GlobalFlags {
  json: boolean;
  dryRun: boolean;
  quiet: boolean;
  /** False when --no-color was passed. Whether colour is actually used is decided by `ctx.out`. */
  color: boolean;
  server: string | undefined;
  token: string | undefined;
  project: string | undefined;
}

export interface Context {
  /** Parsed global flags. Read inside the action only. */
  readonly flags: GlobalFlags;
  /** Shortcuts for `flags.json` and `flags.dryRun`. */
  readonly json: boolean;
  readonly dryRun: boolean;
  /** Resolved server, project and where each came from (flag, environment, config file). The token is hidden. */
  readonly config: Settings;
  /** The saved servers and tokens (read, saveServer, setCurrent, removeServer). Used by login and logout. */
  readonly store: ConfigStore;
  /** The only way to print. */
  readonly out: Output;
  readonly io: Io;
  readonly cliVersion: string;
  /** The operating system, as the injected one (tests pass their own), not `process.platform`. */
  readonly platform: NodeJS.Platform;
  /** The folder commands treat as "here". */
  readonly cwd: string;
  /** Aborted when the person presses Ctrl-C. Pass it to SDK calls and streams. */
  readonly signal: AbortSignal;
  now(): Date;
  /**
   * The SDK client for the configured server, created on first use. Throws `no_server` or `not_signed_in` (exit code 3)
   * with the next step when they are missing. `{ anonymous: true }` skips the token check and sends none: for public
   * routes such as health and the start of a browser login.
   */
  client(options?: { anonymous?: boolean; baseUrl?: string }): Client;
  /**
   * Call on every command that changes something, inside register. Those commands must check `ctx.dryRun` and pass
   * `{ dryRun: true }` to the SDK. Without this call, `--dry-run` on that command is refused with a usage error
   * instead of being ignored, because ignoring it would change things the person asked to only preview.
   */
  supportsDryRun(command: Command): void;
}

export type CommandRegistrar = (program: Command, ctx: Context) => void;

export interface RunDeps {
  stdout?: Io["stdout"];
  stderr?: Io["stderr"];
  stdin?: Io["stdin"];
  env?: Io["env"];
  now?: () => Date;
  /** How the SDK client is made. Tests pass a fake; the default is the real `createClient`. */
  createClient?: (options: ClientOptions) => Client;
  /** Where command files are loaded from. Defaults to this package's own `commands` folder. */
  commandsDir?: string;
  platform?: NodeJS.Platform;
  homedir?: string;
  signal?: AbortSignal;
  /** The folder commands treat as "here" (the folder link is read from it). Defaults to the process's. */
  cwd?: string;
  /** Request limits, for tests. Defaults: `requestTimeoutMs` 30 s for an ordinary call; `uploadIdleMs` 120 s without a byte moving for an upload. */
  limits?: { requestTimeoutMs?: number; uploadIdleMs?: number };
  /** Called with the program once every command is registered; `run` then returns 0 without parsing `argv`. The reference generator reads the real program this way. */
  inspect?: (program: Command) => void;
}

/** An ordinary call gets 30 seconds; an upload is limited by how long nothing moves, never by its total time (a slow link with a big folder). */
export const defaultRequestTimeoutMs = 30_000;
export const defaultUploadIdleMs = 120_000;

export const defaultCommandsDir = fileURLToPath(new URL("./commands/", import.meta.url));

const readVersion = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
};

// Run from sources this file is `main.ts`; run from a built package it is `main.js`. Command files match it.
const sourceExt = extname(fileURLToPath(import.meta.url));

/** Command files: every file with this module's own extension (`.ts` from sources, `.js` from dist) except tests and type declarations, in name order. */
export function commandFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(sourceExt) && !f.endsWith(`.test${sourceExt}`) && !f.endsWith(".d.ts"))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

const nd = brand.cliCommand;

const helpFooter = [
  "",
  "Environment variables:",
  `  ${envNames.server}        server URL (overridden by --server)`,
  `  ${envNames.token}         access token; what an agent uses (overridden by --token)`,
  `  ${envNames.project}       default project id or slug (overridden by --project)`,
  `  ${envNames.configDir}   where saved logins are kept (default: the per-user config folder)`,
  `  ${envNames.debug}         set to 1 to print request lines and stack traces to stderr (tokens are redacted)`,
  "  NO_COLOR              set to disable colour",
  "",
  "Precedence for server and token: flag, then environment variable, then the saved login.",
  "Prefer the environment variable to --token: command lines show up in process lists.",
  "",
  "Output:",
  "  --json prints exactly one JSON document on stdout. Commands that stream print one JSON object per line,",
  `  the last one {"event":"end",...}. Errors in --json mode: {"error":{"code","message","hint","status","detail","requestId"}}.`,
  "  Progress, hints and warnings always go to stderr.",
  "",
  "Exit codes:",
  ...Object.entries(exitCodes).map(([, n]) => `  ${n}  ${exitCodeMeanings[n]}`),
  "",
].join("\n");

/** Turn anything thrown into the error report and exit code to print. The one place errors are classified. */
export function describeError(e: unknown): { report: ErrorReport; exitCode: ExitCode } {
  const base = { status: null, detail: null, requestId: null } as const;
  if (isNomadApiError(e)) {
    return {
      exitCode: exitCodeForApiError(e.code, e.status),
      report: { code: e.code, message: e.message, hint: e.hint, status: e.status, detail: (e.detail as Record<string, unknown> | undefined) ?? null, requestId: e.requestId ?? null },
    };
  }
  if (isNomadInvalidTokenError(e)) {
    return {
      exitCode: exitCodes.notSignedIn,
      report: { ...base, code: "token_invalid", message: e.message, hint: `Check ${envNames.token} or --token, or paste the token again. An agent needs a token made on the server: \`${brand.adminCommand} token create --name <name>\`.`, detail: { problem: e.problem } },
    };
  }
  if (isNomadRedirectError(e)) {
    return {
      exitCode: exitCodes.unreachable,
      report: {
        ...base, status: e.status, code: "redirected", message: e.message,
        hint: `Use the address it points to (--server or ${envNames.server}). The usual cause is an http:// address for a server that answers on https://.`,
        detail: { status: e.status, location: e.location },
      },
    };
  }
  if (isNomadInvalidUrlError(e)) {
    return { exitCode: exitCodes.usage, report: { ...base, code: "usage_error", message: e.message, hint: `Check --server or ${envNames.server}.` } };
  }
  if (isNomadTimeoutError(e)) {
    // Checked before the network branch: a timeout is not "could not be reached". The server may well have acted on the request.
    return {
      exitCode: exitCodes.timedOut,
      report: {
        ...base,
        code: "timed_out",
        message: e.idle
          ? `The upload to ${e.url} stalled: nothing was sent or answered for ${Math.round(e.timeoutMs / 1000)} seconds, so it is not known whether the server received it.`
          : `The server at ${e.url} did not answer within ${Math.round(e.timeoutMs / 1000)} seconds, so it is not known whether it acted on the request.`,
        hint: `If the command changes something (deploy, rollback, delete), look at the current state before running it again, for example \`${nd} deployments list\`. If the server is only slow, try again later.`,
        detail: { url: e.url, timeoutMs: e.timeoutMs },
      },
    };
  }
  if (isNomadNetworkError(e)) {
    const cause = e.cause instanceof Error ? e.cause.message : undefined;
    return {
      exitCode: exitCodes.unreachable,
      report: {
        ...base,
        code: "server_unreachable",
        message: `The server could not be reached at ${e.url}.`,
        hint: `Check the URL (--server or ${envNames.server}) and that the server is running and reachable from this machine, then try again.`,
        detail: { url: e.url, ...(cause && { cause }) },
      },
    };
  }
  if (isNomadUnexpectedResponseError(e) || isNomadContractError(e)) {
    const requestId = e.requestId ?? null;
    const apart = `The CLI and the server may be different versions. Run \`${nd} version\` to compare them and upgrade the older one. If they match, something between you and the server (a proxy) may be answering instead.`;
    return isNomadContractError(e)
      ? {
          exitCode: exitCodes.unexpected,
          report: { ...base, requestId, code: "version_mismatch", message: `The server's answer to ${e.operationId} did not match what this CLI expects.`, hint: apart, detail: { operationId: e.operationId, issues: [...e.issues].slice(0, 5) } },
        }
      : {
          exitCode: exitCodes.unexpected,
          report: { ...base, requestId, status: e.status, code: "version_mismatch", message: `The server sent an answer this CLI does not understand (HTTP ${e.status}).`, hint: apart, detail: { excerpt: e.excerpt } },
        };
  }
  if (e instanceof CliError) {
    return { exitCode: e.exitCode, report: { ...base, code: e.code, message: e.message, hint: e.hint, detail: e.detail ?? null } };
  }
  if (e instanceof CommanderError) {
    const text = e.code === "commander.help" ? "No command was given." : e.message.replace(/^error:\s*/, "");
    const [first = "", ...rest] = text.split("\n");
    const suggestion = rest.join(" ").trim();
    return {
      exitCode: exitCodes.usage,
      report: { ...base, code: "usage_error", message: first, hint: `${suggestion ? `${suggestion} ` : ""}Run \`${nd} --help\` to see the commands and flags.`.trim(), detail: { commander: e.code } },
    };
  }
  return {
    exitCode: exitCodes.unexpected,
    report: {
      ...base,
      code: "unexpected_error",
      message: `Something unexpected went wrong${e instanceof Error && e.message ? `: ${e.message}` : "."}`,
      hint: `Try again. If it keeps happening, run it again with ${envNames.debug}=1 to see the details, and report it with that output.`,
    },
  };
}

/** The status of a program whose output reader has gone away: 128 plus SIGPIPE, what the shell reports for `nd ... | head`. */
export const closedPipeExitCode = 141;

/**
 * A reader that exits early (`camp --help | head -1`) makes the next write fail with EPIPE, an unhandled stream error
 * that prints a stack trace. Nobody is listening, so end quietly. Every line the CLI prints goes through the two
 * process streams, so this is the one place that needs to know.
 */
function endQuietlyWhenClosed(stream: NodeJS.WriteStream): void {
  stream.once("error", (e: NodeJS.ErrnoException) => {
    if (e.code !== "EPIPE") throw e;
    process.exit(closedPipeExitCode);
  });
}

export async function run(argv: readonly string[], deps: RunDeps = {}): Promise<number> {
  if (!deps.stdout) endQuietlyWhenClosed(process.stdout);
  if (!deps.stderr) endQuietlyWhenClosed(process.stderr);
  const io: Io = {
    stdout: deps.stdout ?? process.stdout,
    stderr: deps.stderr ?? process.stderr,
    stdin: deps.stdin ?? process.stdin,
    env: withLegacyEnv(deps.env ?? process.env),
    now: deps.now ?? (() => new Date()),
  };
  const makeClient = deps.createClient ?? createClient;
  const cliVersion = readVersion();
  const signal = deps.signal ?? new AbortController().signal;
  const debug = Boolean(io.env[envNames.debug]);

  const program = new Command();
  // When parsing fails, commander has set no options yet, so look at the raw arguments for these two.
  const before = argv.slice(0, Math.max(0, argv.indexOf("--") === -1 ? argv.length : argv.indexOf("--")));
  const rawJson = before.includes("--json");
  const rawQuiet = before.includes("--quiet");
  const flags = (): GlobalFlags => {
    const o = program.opts<{ json?: boolean; dryRun?: boolean; quiet?: boolean; color?: boolean; server?: string; token?: string; project?: string }>();
    return {
      json: Boolean(o.json) || rawJson, dryRun: Boolean(o.dryRun), quiet: Boolean(o.quiet) || rawQuiet, color: o.color !== false,
      server: o.server, token: o.token, project: o.project,
    };
  };

  let settings: Settings | undefined;
  const config = (): Settings => (settings ??= resolveSettings({ flags: flags(), env: io.env, file: store.read() }));
  const home = deps.homedir ?? osHomedir();
  const store = createConfigStore(configDir(io.env, deps.platform, home), legacyConfigDir(io.env, deps.platform, home));
  const out = createOutput(
    io,
    () => ({ json: flags().json, quiet: flags().quiet, noColor: !flags().color, debug }),
    () => [settings?.token, flags().token, io.env[envNames.token]].filter((s): s is string => Boolean(s)),
  );

  const dryRunCommands = new WeakSet<Command>();
  let client: Client | undefined;
  const debugFetch: typeof fetch = async (input, init) => {
    const started = Date.now();
    const res = await fetch(input, init);
    out.debug(`${init?.method ?? "GET"} ${String(input instanceof Request ? input.url : input)} -> ${res.status} (${Date.now() - started} ms)`);
    return res;
  };

  const ctx: Context = {
    get flags() { return flags(); },
    get json() { return flags().json; },
    get dryRun() { return flags().dryRun; },
    get config() { return config(); },
    store,
    out,
    io,
    cliVersion,
    platform: deps.platform ?? process.platform,
    cwd: deps.cwd ?? process.cwd(),
    signal,
    now: io.now,
    client(options = {}) {
      const c = config();
      const baseUrl = options.baseUrl ?? c.server;
      if (!baseUrl) throw noServer();
      const limits = { userAgent: `${nd}-cli/${cliVersion}`, timeoutMs: deps.limits?.requestTimeoutMs ?? defaultRequestTimeoutMs, uploadIdleTimeoutMs: deps.limits?.uploadIdleMs ?? defaultUploadIdleMs };
      if (options.anonymous || options.baseUrl) return makeClient({ baseUrl, fetch: debugFetch, ...limits });
      if (!c.token) throw notSignedIn(c.server);
      return (client ??= makeClient({ baseUrl, token: c.token, fetch: debugFetch, ...limits }));
    },
    supportsDryRun: (command) => void dryRunCommands.add(command),
  };

  program
    .name(nd)
    .description(`${brand.productName}: deploy and operate apps from the terminal. Every command accepts --json; commands that change something accept --dry-run.`)
    .version(cliVersion, "--version", "print the CLI version")
    .option("--json", "machine output: one JSON document on stdout, nothing else")
    .option("--dry-run", "for commands that change something: print what would happen and change nothing")
    .option("--server <url>", `server URL (env ${envNames.server})`)
    .option("--token <token>", `access token (env ${envNames.token}; prefer the variable)`)
    .option("--project <id-or-slug>", `project to act on (env ${envNames.project})`)
    .option("--no-color", "no colour (also off when NO_COLOR is set or stdout is not a terminal)")
    .option("--quiet", "hide progress and hints on stderr")
    .helpOption("-h, --help", "show help")
    .showSuggestionAfterError(true)
    .configureHelp({ showGlobalOptions: true })
    .configureOutput({
      writeOut: (s) => void io.stdout.write(s),
      writeErr: (s) => void io.stderr.write(s),
      outputError: () => {}, // errors are printed by us, in one place, in the right shape
    })
    .exitOverride()
    .addHelpText("after", helpFooter);

  program.hook("preAction", (_program, action) => {
    if (flags().dryRun && !dryRunCommands.has(action)) {
      throw usageError(
        `\`${nd} ${action.name()}\` does not change anything, so --dry-run has nothing to preview.`,
        "Run it again without --dry-run.",
        { command: action.name() },
      );
    }
  });

  try {
    for (const file of commandFiles(deps.commandsDir ?? defaultCommandsDir)) {
      const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
      if (typeof mod.default !== "function") throw new Error(`${file} must export a function as its default export: (program, ctx) => void`);
      (mod.default as CommandRegistrar)(program, ctx);
    }
    if (deps.inspect) return deps.inspect(program), exitCodes.ok;
    await program.parseAsync([...argv], { from: "user" });
    const outcome = out.streamOutcome();
    return outcome && outcome !== "finished" ? exitCodes.operationFailed : exitCodes.ok;
  } catch (e) {
    if (e instanceof CommanderError && e.exitCode === 0) return exitCodes.ok; // --help, --version
    if (signal.aborted) return 130;
    out.debug(e instanceof Error && e.stack ? e.stack : String(e));
    const { report, exitCode } = describeError(e);
    out.error(report);
    return exitCode;
  }
}
