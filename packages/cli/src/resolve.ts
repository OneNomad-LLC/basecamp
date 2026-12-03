import { brand } from "@nomad-deploy/schema/brand";
import { envNames } from "./config.ts";
import { usageError } from "./errors.ts";
import type { Context } from "./main.ts";

// Which project a command acts on. Shared by every command that needs one (apps, deployments, logs, deploy...).
// Not in `commands/`: the loader treats every file there as a command.

const nd = brand.cliCommand;

/** How a person can choose a project; used in every message that asks them to. */
export const chooseProjectHow = `Choose one with --project <slug>, or set ${envNames.project}=<slug>.`;

/**
 * The project to act on, as a reference the API accepts (an id or a slug).
 * Order: the --project flag, then the ND_PROJECT variable. With neither, if the caller can see exactly one
 * project, that one is used and a line on stderr says so. Otherwise a usage error says how to choose.
 * There is no saved default project yet: the config file does not hold one.
 */
export async function resolveProject(ctx: Context): Promise<string> {
  const given = ctx.config.project;
  if (given) return given;
  const page = await ctx.client().projectsList({ query: { limit: 10 }, signal: ctx.signal });
  const [only] = page.items;
  if (only && page.items.length === 1 && !page.nextCursor) {
    ctx.out.info(`Using project ${only.slug}, the only one you can see. ${chooseProjectHow}`);
    return only.id;
  }
  if (!only) {
    throw usageError("There is no project to use: you cannot see any project yet.", `Create one with \`${nd} projects create <name>\`, then run this again.`);
  }
  const names = page.items.map((p) => p.slug).join(", ");
  throw usageError(
    `No project was chosen, and you can see more than one (${names}${page.nextCursor ? ", and more" : ""}).`,
    `${chooseProjectHow} \`${nd} projects list\` shows them all.`,
    { projects: page.items.map((p) => p.slug) },
  );
}

/** The project reference and the app reference (a slug or an id, as the person typed it) for an app command. */
export async function resolveApp(ctx: Context, app: string): Promise<{ project: string; app: string }> {
  if (!app.trim()) throw usageError("The app name is empty.", `Give the app's slug or id. \`${nd} apps list\` shows them.`);
  return { project: await resolveProject(ctx), app };
}
