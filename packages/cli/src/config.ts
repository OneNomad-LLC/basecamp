import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { brand } from "@onenomad/schema/brand";
import { z } from "zod";
import { CliError, exitCodes, usageError } from "./errors.ts";

// Where the CLI keeps the servers a person has signed in to. One JSON file in the platform's per-user
// config directory, readable by the owner only. The token in it is a secret: nothing prints it.

export const envNames = {
  server: `${brand.envPrefix}SERVER`,
  token: `${brand.envPrefix}TOKEN`,
  project: `${brand.envPrefix}PROJECT`,
  configDir: `${brand.envPrefix}CONFIG_DIR`,
  debug: `${brand.envPrefix}DEBUG`,
} as const;

const savedServerSchema = z.object({ token: z.string().min(1).optional() });
export const configFileSchema = z.object({
  version: z.literal(1),
  /** The server used when no flag or environment variable names one. Null when none is chosen. */
  current: z.string().nullable(),
  /** Keyed by server URL without a trailing slash. */
  servers: z.record(z.string(), savedServerSchema),
});
export type ConfigFile = z.infer<typeof configFileSchema>;
export const emptyConfig = (): ConfigFile => ({ version: 1, current: null, servers: {} });

type Env = Record<string, string | undefined>;

/** The command, environment prefix and config folder name before the rename to Nomad Basecamp. */
const legacy = { cliCommand: "nd", envPrefix: "ND_" } as const;

/** shortcut: the old ND_ names keep working by being copied under their CAMP_ names (the new name wins); drop this once saved logins and agents have moved. */
export function withLegacyEnv(env: Env): Env {
  const out = { ...env };
  for (const [k, v] of Object.entries(env)) {
    const renamed = brand.envPrefix + k.slice(legacy.envPrefix.length);
    if (k.startsWith(legacy.envPrefix) && out[renamed] === undefined) out[renamed] = v;
  }
  return out;
}

/** Where the previous name kept its saved logins, or null when the config folder is set by hand (then there is nothing older to find). */
export function legacyConfigDir(env: Env, platform?: NodeJS.Platform, home?: string): string | null {
  return env[envNames.configDir] ? null : configDir(env, platform, home, legacy.cliCommand);
}

/**
 * Linux: $XDG_CONFIG_HOME/camp or ~/.config/camp. macOS: ~/Library/Application Support/camp.
 * Windows: %APPDATA%\camp.`<ENV_PREFIX>CONFIG_DIR` overrides all of them. The folder name is the CLI command from brand.
 */
export function configDir(env: Env, platform: NodeJS.Platform = process.platform, home: string = osHomedir(), app: string = brand.cliCommand): string {
  const override = env[envNames.configDir];
  if (override) return override;
  if (platform === "win32") return join(env["APPDATA"] || join(home, "AppData", "Roaming"), app);
  if (platform === "darwin") return join(home, "Library", "Application Support", app);
  const xdg = env["XDG_CONFIG_HOME"];
  return join(xdg && xdg.startsWith("/") ? xdg : join(home, ".config"), app);
}

/** `https://host:3000/` becomes `https://host:3000`. Anything that is not an http(s) URL is a usage error. */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw usageError(`"${raw}" is not a valid server URL.`, "Give the full address, for example https://deploy.example.com.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw usageError(`"${raw}" is not an http or https URL.`, "Give the full address, for example https://deploy.example.com.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export interface ConfigStore {
  readonly path: string;
  /** The saved file, or an empty one when none exists yet. Throws `config_invalid` when the file is damaged. */
  read(): ConfigFile;
  write(file: ConfigFile): void;
  /** Save (or replace) a server's token. By default it also becomes the current server. */
  saveServer(url: string, token: string, options?: { makeCurrent?: boolean }): ConfigFile;
  setCurrent(url: string): ConfigFile;
  /** Forget a server and its token. If it was current, no server is current afterwards. */
  removeServer(url: string): ConfigFile;
}

export function createConfigStore(dir: string, oldDir: string | null = null): ConfigStore {
  const path = join(dir, "config.json");
  const oldPath = oldDir ? join(oldDir, "config.json") : null;
  const read = (): ConfigFile => {
    // Nothing saved under the new name yet: read the login the old name saved. The next write goes to the new folder.
    const from = existsSync(path) || !oldPath || !existsSync(oldPath) ? path : oldPath;
    if (!existsSync(from)) return emptyConfig();
    const damaged = (why: string) =>
      new CliError({
        code: "config_invalid",
        message: `The saved settings at ${from} could not be read: ${why}.`,
        hint: `Delete that file and sign in again with \`${brand.cliCommand} login\`.`,
        exitCode: exitCodes.unexpected,
        detail: { path: from },
      });
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(from, "utf8"));
    } catch {
      throw damaged("it is not valid JSON");
    }
    const parsed = configFileSchema.safeParse(raw);
    if (!parsed.success) throw damaged("it does not have the expected shape");
    return parsed.data;
  };
  const write = (file: ConfigFile): void => {
    // The folder and file are private to the owner (ignored on Windows, where the profile folder is already per-user).
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  };
  const update = (change: (file: ConfigFile) => void): ConfigFile => {
    const file = read();
    change(file);
    write(file);
    return file;
  };
  return {
    path,
    read,
    write,
    saveServer: (url, token, options) =>
      update((f) => {
        const key = normalizeServerUrl(url);
        f.servers[key] = { token };
        if (options?.makeCurrent !== false || !f.current) f.current = key;
      }),
    setCurrent: (url) =>
      update((f) => {
        const key = normalizeServerUrl(url);
        if (!(key in f.servers)) {
          throw usageError(`${key} is not a saved server.`, `Sign in to it first with \`${brand.cliCommand} login --server ${key}\`.`);
        }
        f.current = key;
      }),
    removeServer: (url) =>
      update((f) => {
        const key = normalizeServerUrl(url);
        delete f.servers[key];
        if (f.current === key) f.current = null;
      }),
  };
}

export type Source = "flag" | "env" | "config";

export interface Settings {
  server: string | undefined;
  serverSource: Source | undefined;
  tokenSource: Source | undefined;
  project: string | undefined;
  /** Never enumerable: it is left out of JSON.stringify and console output. Read it only to build the SDK client. */
  readonly token: string | undefined;
}

/**
 * Precedence for each value: flag, then environment variable, then the saved file.
 * A saved token is used only for the server it was saved for, so a --server flag never sends your token somewhere else.
 */
export function resolveSettings(input: { flags: { server?: string | undefined; token?: string | undefined; project?: string | undefined }; env: Env; file: ConfigFile }): Settings {
  const { flags, env, file } = input;
  let server: string | undefined;
  let serverSource: Source | undefined;
  if (flags.server) [server, serverSource] = [normalizeServerUrl(flags.server), "flag"];
  else if (env[envNames.server]) [server, serverSource] = [normalizeServerUrl(env[envNames.server]!), "env"];
  else if (file.current) [server, serverSource] = [file.current, "config"];

  let token: string | undefined;
  let tokenSource: Source | undefined;
  const saved = server ? file.servers[server]?.token : undefined;
  if (flags.token) [token, tokenSource] = [flags.token, "flag"];
  else if (env[envNames.token]) [token, tokenSource] = [env[envNames.token], "env"];
  else if (saved) [token, tokenSource] = [saved, "config"];

  const settings: Settings = {
    server,
    serverSource,
    tokenSource,
    project: flags.project || env[envNames.project] || undefined,
    token: undefined,
  };
  Object.defineProperty(settings, "token", { value: token, enumerable: false });
  return settings;
}
