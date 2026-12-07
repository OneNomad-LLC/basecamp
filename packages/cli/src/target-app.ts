import { brand, redeployCommand } from "@onenomad/schema/brand";
import { usageError } from "./errors.ts";
import { linkApplies, usableLink } from "./folder-link.ts";
import type { Context } from "./main.ts";
import { resolveApp, resolveProject } from "./resolve.ts";

// Which app a command acts on when the person may leave it out (`camp logs`, `camp rollback`, `camp deployments list`).
// Not in `commands/`: the loader treats every file there as a command.

const nd = brand.cliCommand;

/**
 * The project and app to act on. An app given on the command line (a slug or an id) always wins.
 * Without one: the folder's saved link, then the only app in the project, else a usage error that lists the apps.
 * `guess: false` (for a command that changes what visitors get) removes "the only app": its meaning would change the day a
 * second app is made, and nobody at a terminal is there to notice. Then only a named app or the folder's link will do.
 */
export async function resolveAppOrOnly(ctx: Context, appRef: string | undefined, options: { guess?: boolean } = {}): Promise<{ project: string; app: string }> {
  if (appRef !== undefined) return resolveApp(ctx, appRef);

  const link = usableLink(ctx, ctx.cwd);
  if (link && linkApplies(ctx, link)) {
    ctx.out.info(`Using app ${link.appSlug}, from the link in this folder. Name one to choose: \`${nd} <command> <app>\`.`);
    return { project: link.project, app: link.app };
  }

  const project = await resolveProject(ctx);
  const page = await ctx.client().appsList({ params: { project }, query: { limit: 20 }, signal: ctx.signal });
  const [only] = page.items;
  if (options.guess === false && only) {
    const slugs = page.items.map((a) => a.slug);
    throw usageError(
      `No app was named, and without a terminal this command does not guess which app to change (the apps here: ${slugs.join(", ")}${page.nextCursor ? ", and more" : ""}).`,
      `Name the app: \`${nd} <command> ${slugs[0]}\`, or run it in a folder that \`${nd} deploy\` linked to its app.`,
      { apps: slugs },
    );
  }
  if (only && page.items.length === 1 && !page.nextCursor) {
    ctx.out.info(`Using app ${only.slug}, the only one in this project. Name one to choose: \`${nd} <command> <app>\`.`);
    return { project, app: only.id };
  }
  if (!only) {
    throw usageError("This project has no apps yet.", `Create one with \`${nd} apps create <name>\`, deploy it with \`${redeployCommand}\`, then run this again.`);
  }
  const slugs = page.items.map((a) => a.slug);
  throw usageError(
    `No app was named, and this project has more than one (${slugs.join(", ")}${page.nextCursor ? ", and more" : ""}).`,
    `Name the app: \`${nd} <command> ${slugs[0]}\`. \`${nd} apps list\` shows them all.`,
    { apps: slugs },
  );
}
