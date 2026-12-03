import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { configDir, createConfigStore, emptyConfig, legacyConfigDir, normalizeServerUrl, resolveSettings, withLegacyEnv } from "../src/config.ts";
import { CliError } from "../src/errors.ts";
import { cleanTempDirs, makeTempDir, runCli, sendJson, startFakeServer } from "../src/testing.ts";

afterAll(cleanTempDirs);

describe("where the config lives", () => {
  const app = brand.cliCommand;
  it("uses the platform's per-user config folder, named from brand", () => {
    expect(configDir({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a")).toBe(join("C:\\Users\\a\\AppData\\Roaming", app));
    expect(configDir({}, "win32", "C:\\Users\\a")).toBe(join("C:\\Users\\a", "AppData", "Roaming", app));
    expect(configDir({}, "darwin", "/Users/a")).toBe(join("/Users/a", "Library", "Application Support", app));
    expect(configDir({}, "linux", "/home/a")).toBe(join("/home/a", ".config", app));
    expect(configDir({ XDG_CONFIG_HOME: "/xdg" }, "linux", "/home/a")).toBe(join("/xdg", app));
    expect(configDir({ XDG_CONFIG_HOME: "relative" }, "linux", "/home/a")).toBe(join("/home/a", ".config", app));
  });
  it("can be moved with the config dir variable", () => {
    expect(configDir({ CAMP_CONFIG_DIR: "/somewhere" }, "linux", "/home/a")).toBe("/somewhere");
  });
});

describe("what the old name left behind", () => {
  it("reads old ND_ variables as their CAMP_ names, the new name winning", () => {
    expect(withLegacyEnv({ ND_TOKEN: "old", ND_SERVER: "s", CAMP_SERVER: "new", OTHER: "x" })).toMatchObject({ CAMP_TOKEN: "old", CAMP_SERVER: "new", OTHER: "x" });
  });
  it("finds the old config folder, unless the folder was set by hand", () => {
    expect(legacyConfigDir({}, "linux", "/home/a")).toBe(join("/home/a", ".config", "nd"));
    expect(legacyConfigDir({ CAMP_CONFIG_DIR: "/somewhere" }, "linux", "/home/a")).toBeNull();
  });
  it("reads a saved login from the old folder until the new one has its own, and writes to the new one, old login included", () => {
    const [oldDir, newDir] = [join(makeTempDir(), "nd"), join(makeTempDir(), "camp")];
    createConfigStore(oldDir).saveServer("https://one.example.com", "tok1");
    const store = createConfigStore(newDir, oldDir);
    expect(store.read().servers["https://one.example.com"]).toEqual({ token: "tok1" });
    store.saveServer("https://two.example.com", "tok2");
    expect(createConfigStore(newDir).read().current).toBe("https://two.example.com");
    expect(Object.keys(createConfigStore(newDir).read().servers)).toHaveLength(2); // the old login came along
  });
});

describe("the config store", () => {
  const fresh = () => createConfigStore(join(makeTempDir(), "nested", brand.cliCommand));

  it("reads an empty config when nothing is saved, and creates the folder on first write", () => {
    const store = fresh();
    expect(store.read()).toEqual(emptyConfig());
    store.saveServer("https://one.example.com/", "tok1");
    expect(store.read()).toEqual({ version: 1, current: "https://one.example.com", servers: { "https://one.example.com": { token: "tok1" } } });
  });

  it("keeps several servers, marks one current, and forgets one", () => {
    const store = fresh();
    store.saveServer("https://one.example.com", "tok1");
    store.saveServer("https://two.example.com", "tok2");
    expect(store.read().current).toBe("https://two.example.com");
    store.saveServer("https://three.example.com", "tok3", { makeCurrent: false });
    expect(store.read().current).toBe("https://two.example.com");
    store.setCurrent("https://one.example.com");
    expect(store.read().current).toBe("https://one.example.com");
    expect(() => store.setCurrent("https://nope.example.com")).toThrow(CliError);
    store.removeServer("https://one.example.com");
    const after = store.read();
    expect(after.current).toBeNull();
    expect(Object.keys(after.servers).sort()).toEqual(["https://three.example.com", "https://two.example.com"]);
  });

  it.skipIf(process.platform === "win32")("writes with owner-only permissions", () => {
    const store = fresh();
    store.saveServer("https://one.example.com", "tok1");
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(store.path, "..")).mode & 0o777).toBe(0o700);
    store.saveServer("https://one.example.com", "tok2"); // replacing keeps them
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary files behind", () => {
    const store = fresh();
    store.saveServer("https://one.example.com", "tok1");
    store.saveServer("https://one.example.com", "tok2");
    const dir = join(store.path, "..");
    expect(JSON.parse(readFileSync(store.path, "utf8")).servers["https://one.example.com"].token).toBe("tok2");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("reports a damaged file with the next step instead of crashing", () => {
    const dir = makeTempDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), "{ not json");
    const store = createConfigStore(dir);
    expect(() => store.read()).toThrow(expect.objectContaining({ code: "config_invalid", hint: expect.stringContaining("login") }));
  });

  it("rejects a server address that is not an http(s) URL", () => {
    expect(() => normalizeServerUrl("deploy.example.com")).toThrow(CliError);
    expect(() => normalizeServerUrl("ftp://x")).toThrow(CliError);
    expect(normalizeServerUrl("http://localhost:3000//")).toBe("http://localhost:3000");
  });
});

describe("precedence: flag, then environment, then the saved file", () => {
  const file = {
    version: 1 as const,
    current: "https://saved.example.com",
    servers: { "https://saved.example.com": { token: "saved-token" }, "https://other.example.com": { token: "other-token" } },
  };

  it("uses the saved login when nothing else is given", () => {
    const s = resolveSettings({ flags: {}, env: {}, file });
    expect(s).toMatchObject({ server: "https://saved.example.com", serverSource: "config", tokenSource: "config" });
    expect(s.token).toBe("saved-token");
  });
  it("lets the environment beat the saved file, and a flag beat the environment", () => {
    const env = { CAMP_SERVER: "https://env.example.com", CAMP_TOKEN: "env-token", CAMP_PROJECT: "env-proj" };
    const e = resolveSettings({ flags: {}, env, file });
    expect(e).toMatchObject({ server: "https://env.example.com", serverSource: "env", tokenSource: "env", project: "env-proj" });
    const f = resolveSettings({ flags: { server: "https://flag.example.com", token: "flag-token", project: "flag-proj" }, env, file });
    expect(f).toMatchObject({ server: "https://flag.example.com", serverSource: "flag", tokenSource: "flag", project: "flag-proj" });
    expect(f.token).toBe("flag-token");
  });
  it("uses the saved token only for the server it was saved for", () => {
    const other = resolveSettings({ flags: { server: "https://other.example.com/" }, env: {}, file });
    expect(other.token).toBe("other-token");
    const unknown = resolveSettings({ flags: { server: "https://unknown.example.com" }, env: {}, file });
    expect(unknown.token).toBeUndefined();
    expect(unknown.tokenSource).toBeUndefined();
  });
  it("hides the token from JSON and enumeration", () => {
    const s = resolveSettings({ flags: {}, env: {}, file });
    expect(JSON.stringify(s)).not.toContain("saved-token");
    expect(Object.keys(s)).not.toContain("token");
  });
});

describe("a saved login is used by the CLI", () => {
  it("sends the saved token to its own server and never to another one", async () => {
    const saved = await startFakeServer((_req, res) => sendJson(res, 200, { status: "ok", version: "1.0.0", checks: {} }));
    const other = await startFakeServer((_req, res) => sendJson(res, 200, { status: "ok", version: "2.0.0", checks: {} }));
    try {
      const dir = makeTempDir();
      createConfigStore(dir).saveServer(saved.url, "saved-secret-token");
      const probe = (argv: string[]) => runCli(["--json", ...argv], { env: { CAMP_CONFIG_DIR: dir } });
      expect((await probe(["version"])).json()).toMatchObject({ server: { url: saved.url, version: "1.0.0" } });
      expect((await probe(["version", "--server", other.url])).json()).toMatchObject({ server: { url: other.url, version: "2.0.0" } });
      expect(saved.requests.length + other.requests.length).toBe(2);
    } finally {
      await saved.close();
      await other.close();
    }
  });
});
