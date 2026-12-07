import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { normalizeServerUrl } from "./config.ts";
import type { Context } from "./main.ts";
import { toolFolder } from "./pack.ts";

// The link between a folder and an app, written by `camp deploy` and read by every command that may leave the app out.
// The one place it is read and judged. Not in `commands/`: the loader treats every file there as a command.

/** `<folder>/.camp/link.json`. Ids and the server address only: no token, nothing secret. Written once, after the first deploy. */
const linkSchema = z.object({ version: z.literal(1), server: z.string(), project: z.string(), projectSlug: z.string(), app: z.string(), appSlug: z.string() });
export type Link = z.infer<typeof linkSchema>;
export const linkPath = (dir: string): string => join(dir, toolFolder, "link.json");

export type StoredLink = { state: "none" } | { state: "damaged" } | { state: "ok"; link: Link };

export function readLink(dir: string): StoredLink {
  const path = linkPath(dir);
  if (!existsSync(path)) return { state: "none" };
  try {
    const parsed = linkSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? { state: "ok", link: parsed.data } : { state: "damaged" };
  } catch {
    return { state: "damaged" };
  }
}

/** The link to act on: a damaged one is warned about and a link for another server is said to be ignored; neither is touched. */
export function usableLink(ctx: Context, dir: string, stored: StoredLink = readLink(dir)): Link | null {
  if (stored.state === "damaged") ctx.out.warn(`${linkPath(dir)} could not be read, so it is ignored (and left as it is). Delete it to start again.`);
  if (stored.state !== "ok") return null;
  if (ctx.config.server && normalizeServerUrl(stored.link.server) !== normalizeServerUrl(ctx.config.server)) {
    ctx.out.info(`This folder's link is for ${stored.link.server}, not ${ctx.config.server}, so it is ignored.`);
    return null;
  }
  return stored.link;
}

/** A link applies only when no project was chosen (`--project`, CAMP_PROJECT) or the one chosen is the link's. */
export const linkApplies = (ctx: Context, link: Link): boolean => {
  const explicit = ctx.config.project;
  return !explicit || explicit === link.project || explicit === link.projectSlug;
};
