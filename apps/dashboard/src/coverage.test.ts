import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { routeList } from "@onenomad/schema/routes/registry";
import { coverage } from "./coverage.ts";

// F22: every route of the API is in the dashboard (or left out for a stated reason), and the dashboard calls nothing but the API's routes.

const src = dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(join(src, file), "utf8");
const sources = (dir = src): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const path = join(dir, e.name);
  return e.isDirectory() ? sources(path) : /\.tsx?$/.test(e.name) && !e.name.endsWith(".test.ts") ? [relative(src, path).replaceAll("\\", "/")] : [];
});

describe("dashboard coverage of the API (F22)", () => {
  const ids = routeList.map((r) => r.operationId);

  it("names every route of the registry", () => {
    expect(ids.filter((id) => !(id in coverage))).toEqual([]);
  });

  it("names no route that does not exist", () => {
    expect(Object.keys(coverage).filter((id) => !ids.includes(id as never))).toEqual([]);
  });

  it("has each covered route called, through the SDK, in the screens it names", () => {
    const missing: string[] = [];
    for (const [id, c] of Object.entries(coverage)) {
      if ("supersededBy" in c) {
        const twin = coverage[c.supersededBy];
        if (!twin || !("screens" in twin)) missing.push(`${id}: its twin ${c.supersededBy} is not covered by a screen`);
        continue;
      }
      if (!("screens" in c)) continue;
      if (c.screens.length === 0) missing.push(`${id}: no screen named`);
      for (const file of c.screens) if (!read(file).includes(`api.${id}(`)) missing.push(`${id}: no api.${id}( in ${file}`);
    }
    expect(missing).toEqual([]);
  });

  it("leaves out only routes with a reason, and keeps that list short", () => {
    const left = Object.entries(coverage).filter(([, c]) => "leftOut" in c);
    expect(left.every(([, c]) => "leftOut" in c && c.leftOut.length > 20)).toBe(true);
    expect(left.length).toBeLessThanOrEqual(15);
  });

  it("marks a route whose screen is still to come with its task, and drops the mark once a screen calls it", () => {
    const soon = Object.entries(coverage).filter(([, c]) => "comingIn" in c);
    expect(soon.every(([, c]) => "comingIn" in c && /^\d+\.\d+$/.test(c.comingIn))).toBe(true);
    const all = sources().map(read).join("\n");
    expect(soon.map(([id]) => id).filter((id) => all.includes(`api.${id}(`))).toEqual([]);
  });

  it("does not call a route it has left out", () => {
    const left = Object.entries(coverage).filter(([, c]) => "leftOut" in c).map(([id]) => id);
    const all = sources().map(read).join("\n");
    expect(left.filter((id) => all.includes(`api.${id}(`))).toEqual([]);
  });
});

describe("the dashboard makes no call the CLI could not make", () => {
  // The only places that reach the network without the SDK's typed method: the SDK's own fetch wrapper (it sends the sign-in
  // redirect), and the browser's PUT to a presigned bucket address the API handed out (bucketsObjectsUpload).
  const allowedFetch = new Set(["api.ts", "screens/Bucket.tsx"]);

  it("uses fetch only where it is allowed", () => {
    expect(sources().filter((f) => /\bfetch\(/.test(read(f)) && !allowedFetch.has(f))).toEqual([]);
  });

  it("opens no stream, socket or request of its own, and writes no API path", () => {
    const bad = sources().filter((f) => /\b(EventSource|WebSocket|XMLHttpRequest|sendBeacon)\b|["'`]\/v1\//.test(read(f).replace(/^\s*\/\/.*$/gm, "")));
    expect(bad).toEqual([]);
  });

  it("follows logs through the SDK's stream methods", () => {
    expect(read("screens/parts.tsx")).toContain("api.deploymentsLogsStream(");
    expect(read("screens/AppLogs.tsx") + read("screens/parts.tsx")).toContain("api.appsLogsStream(");
  });
});
