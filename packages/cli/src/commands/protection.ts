import { protectionLimits, protectionMethods, protectionModes, type Protection } from "@onenomad/schema/entities/protection";
import type { Command } from "commander";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { resolveProject } from "../resolve.ts";

// Deployment protection (task 10.2): ask visitors to sign in as a member of the project, or to type a shared password, before a project's previews (or previews and production) answer.

interface Flags { mode?: string; method?: string; passwordStdin?: boolean }

const who = "Showing it needs membership of the project. Changing it needs a project admin and, for a token, the `deploy` scope. The project comes from --project, then CAMP_PROJECT.";

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text.replace(/\r?\n$/, "");
}

const oneOf = <T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): T | undefined => {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw usageError(`${flag} is ${allowed.join(", ")}, not "${raw}".`);
  return raw as T;
};

const coverage = (p: Protection): string => (p.mode === "off" ? "off" : `${p.mode === "all" ? "previews and production (custom domains included)" : "previews"}, by ${p.method === "signin" ? "sign-in (members of the project)" : "a shared password"}`);
const summary = (slug: string, p: Protection): string => [
  `${slug}: protection is ${coverage(p)}.`,
  ...(p.method === "password" ? [`Shared password: ${p.passwordSet ? "saved" : "not set"}.`] : []),
  ...(!p.available && p.mode !== "off" ? ["This server cannot enforce it yet: upgrade it (the installer, or `camp-admin upgrade`)."] : []),
].join("\n");

export default function register(program: Command, ctx: Context): void {
  const cmd = program.command("protection").description("Deployment protection: ask visitors to sign in (members of the project) or type a shared password before previews, or previews and production, answer");

  const show = cmd.command("show").description("Show how the project is protected")
    .action(async () => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().protectionGet({ params: { project }, signal: ctx.signal });
      ctx.out.result(res, summary(project, res));
    });
  helpAfter(show, [`${nd} protection show --project shop`, `${nd} protection show --json`], [exitCodes.notFound], who);

  const set = cmd.command("set").description("Change the project's protection")
    .option("--mode <mode>", `${protectionModes.join(", ")}: nothing, every preview address, or previews and production (custom domains included)`)
    .option("--method <method>", `${protectionMethods.join(" or ")}: a member of the project signs in to Basecamp, or one shared password`)
    .option("--password-stdin", `read the shared password (${protectionLimits.passwordMin} to ${protectionLimits.passwordMax} characters) from standard input, so it stays out of the shell history and the process list`)
    .action(async (opts: Flags) => {
      const mode = oneOf("--mode", opts.mode, protectionModes);
      const method = oneOf("--method", opts.method, protectionMethods);
      if (!mode && !method && !opts.passwordStdin) throw usageError("Say what to change: --mode, --method or --password-stdin.", `For example \`${nd} protection set --mode previews --method signin\`.`);
      let password: string | undefined;
      if (opts.passwordStdin) {
        password = await readStdin(ctx.io.stdin);
        if (!password) throw usageError("Nothing was read from standard input for the password.", `Pipe it in: \`printf '%s' "$PASSWORD" | ${nd} protection set --method password --password-stdin\`.`);
      }
      const project = await resolveProject(ctx);
      const body = { ...(mode && { mode }), ...(method && { method }), ...(password !== undefined && { password }) };
      const res = await ctx.client().protectionSet({ params: { project }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, summary(project, res));
    });
  ctx.supportsDryRun(set);
  helpAfter(set, [
    `${nd} protection set --mode previews --method signin`,
    `${nd} protection set --mode all --method signin --dry-run`,
    `printf '%s' "$PASSWORD" | ${nd} protection set --mode previews --method password --password-stdin`,
    `${nd} protection set --mode off`,
  ], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict], [
    "New projects start with previews protected by sign-in; projects from before it are off. `all` also covers production and its custom domains, so anything that calls the app without a browser (a webhook, an outside health check) is turned away.",
    "Changing the method or the password signs everyone out of the protected addresses. Refused (exit 11) when the server was installed before protection existed: upgrade it first.",
    who,
  ].join("\n"));
}
