import { afterAll, describe, expect, it } from "vitest";
import { brand } from "@onenomad/schema/brand";
import { createClient } from "@onenomad/sdk/client";
import { cleanTempDirs, runCli, sendJson, startFakeServer } from "../src/testing.ts";

// C11: a token that cannot be sent as a header (a newline from a bad paste, a character outside ASCII, a control character)
// used to make fetch throw an error that quoted the whole header, which the CLI then printed. The token must never appear in
// any output, however malformed. The distinctive part is what the search looks for.

afterAll(cleanTempDirs);

const MARK = "LEAKMARK7Q2X";
const bad: Array<[string, string]> = [
  ["a newline", `${brand.tokenPrefix}first${MARK}\nsecondlineXQ`],
  ["a non-ASCII character", `${brand.tokenPrefix}${MARK}€euroXQ`],
  ["a control character", `${brand.tokenPrefix}${MARK}\u0001ctlXQ`],
  ["a space", `${brand.tokenPrefix}${MARK} tailXQ`],
];

describe("createClient with a token that cannot be a header value", () => {
  it.each(bad)("refuses %s up front, with an error that does not contain the token", (_name, token) => {
    let message = "";
    try {
      createClient({ baseUrl: "http://127.0.0.1:1", token });
    } catch (e) {
      message = e instanceof Error ? `${e.name} ${e.message} ${JSON.stringify(e)} ${String((e as { cause?: unknown }).cause ?? "")}` : String(e);
    }
    expect(message, "createClient should throw").not.toBe("");
    expect(message).not.toContain(MARK);
    expect(message).not.toContain("secondlineXQ");
  });
});

describe("the CLI with such a token", () => {
  const everything = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;
  const leaks = (text: string) => [MARK, "secondlineXQ", "euroXQ", "ctlXQ", "tailXQ"].filter((s) => text.includes(s));

  it.each(bad)("never prints %s, through every way a token comes in", async (_name, token) => {
    const server = await startFakeServer((_req, res) => sendJson(res, 200, { status: "ok", version: "1", checks: {} }));
    try {
      for (const json of [false, true]) {
        const flag = json ? ["--json"] : [];
        const runs = [
          await runCli(["login", server.url, "--token-stdin", ...flag], { stdinText: `${token}\n`, env: { CAMP_DEBUG: "1" } }),
          await runCli(["login", server.url, "--token", token, ...flag], { env: { CAMP_DEBUG: "1" } }),
          await runCli(["login", server.url, ...flag], { env: { CAMP_TOKEN: token, CAMP_DEBUG: "1" } }),
          await runCli(["whoami", ...flag], { env: { CAMP_SERVER: server.url, CAMP_TOKEN: token, CAMP_DEBUG: "1" } }),
          await runCli(["apps", "list", "--project", "p", ...flag], { env: { CAMP_SERVER: server.url, CAMP_TOKEN: token, CAMP_DEBUG: "1" } }),
        ];
        for (const r of runs) {
          expect(leaks(everything(r)), everything(r)).toEqual([]);
          expect(r.code).toBe(3); // the token is not usable: not signed in
          expect(everything(r)).toMatch(/token/i);
        }
      }
    } finally {
      await server.close();
    }
  });
});
