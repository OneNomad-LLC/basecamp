import { createInterface } from "node:readline";
import { brand } from "@onenomad/schema/brand";
import { usageError } from "./errors.ts";
import type { Context } from "./main.ts";

// Confirming something that cannot be undone. A person at a terminal types the name; anything else (an agent,
// CI, a pipe) is never asked: it must say --yes, or preview with --dry-run.

const nd = brand.cliCommand;

/** True only when a person can answer: input and output are both a terminal, and the output is not --json. */
export const canPrompt = (ctx: Context): boolean => Boolean(ctx.io.stdin.isTTY && ctx.io.stdout.isTTY) && !ctx.json;

/** Call before any request. Throws a usage error when there is nobody to ask and no --yes. Returns true when a prompt is needed. */
export function needsPrompt(ctx: Context, options: { yes: boolean | undefined; what: string; command: string; verb?: string }): boolean {
  if (options.yes) return false;
  if (canPrompt(ctx)) return true;
  throw usageError(
    `${options.verb ?? "Deleting"} ${options.what} cannot be undone, and there is no terminal to ask you, so it needs --yes.`,
    `Add --yes to confirm, or run \`${nd} ${options.command} --dry-run\` first to see what would be removed.`,
  );
}

/** Asks one question on stderr and returns the line typed ("" when the input ends or Ctrl-C is pressed). Call only when `canPrompt`. */
export async function askLine(ctx: Context, prompt: string): Promise<string> {
  ctx.io.stderr.write(`${prompt} `);
  const rl = createInterface({ input: ctx.io.stdin, terminal: false });
  const answer = await new Promise<string>((resolve) => {
    rl.once("line", resolve);
    rl.once("close", () => resolve(""));
    // Ctrl-C ends the question (the shell then exits 130), also one pressed before the question was asked: an abort that
    // already happened fires no event, so check it first. After the listeners above, since closing emits "close" at once.
    if (ctx.signal.aborted) rl.close();
    else ctx.signal.addEventListener("abort", () => rl.close(), { once: true });
  });
  rl.close();
  return answer.trim();
}

/** Ask for the name to be typed back. Throws a usage error when it does not match, and nothing is deleted. */
export async function confirmByName(ctx: Context, options: { prompt: string; accept: readonly string[]; unchanged?: string }): Promise<void> {
  if (!options.accept.includes(await askLine(ctx, options.prompt))) {
    throw usageError(`What you typed does not match, so ${options.unchanged ?? "nothing was deleted"}.`, `Run the command again and type ${options.accept.map((a) => `"${a}"`).join(" or ")} exactly, or pass --yes.`);
  }
}
