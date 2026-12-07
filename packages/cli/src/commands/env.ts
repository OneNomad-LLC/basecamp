import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { branchNameSchema } from "@onenomad/schema/entities/common";
import { envVarInputSchema, envVarLimits, reservedEnvVarKeys, type EnvVar, type EnvVarInput } from "@onenomad/schema/entities/env-var";
import type { Command } from "commander";
import { canPrompt, confirmByName, needsPrompt } from "../confirm.ts";
import { actorLabel } from "../deployment-view.ts";
import { parseDotenv } from "../dotenv.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Environment variables. A value is never taken from argv (it would land in shell history, process lists and the logs of
// whoever copies the command) and never printed back, except by `env list` when the API itself returned it.

interface Flags {
  app?: string;
  preview?: boolean;
  secret?: boolean;
  fromFile?: string;
  yes?: boolean;
  shared?: boolean;
  projects?: string;
  environments?: string;
  branch?: string;
}

const wayIn = `printf %s "$VALUE" | ${nd} env set KEY --secret`;
const targetHelp = [
  "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). With no terminal it never guesses for a change. The project comes from --project, then CAMP_PROJECT.",
  "Which environment: production, or --preview (every preview of the app shares one set).",
  "A change takes effect on the next deploy; the running version is not touched.",
].join("\n");
const valueRule = `Values come in one way for every variable, secret or not: from standard input or from --from-file, never from the command line (a value on the command line lands in shell history and in the logs of anything that copies the command). Example: \`${wayIn}\`. Values are never printed back, and are hidden from errors and --debug output.`;

const commaList = (v?: string): string[] => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
/** The account-level variables (`--shared`): where they apply and which projects they are linked to. The API checks the values. */
const sharedScope = (opts: Flags) => ({ environments: (opts.environments ? commaList(opts.environments) : ["production"]) as Array<"production" | "preview">, projects: commaList(opts.projects) });
const sharedHelp = "With --shared the variable is account-level (the owner's): set once, linked to the projects named by --projects (comma separated slugs; it replaces the current links) and applied to production, preview or both (--environments production,preview; default production). Every app of a linked project gets it at its next deploy; an app's own variable of the same name wins. A shared secret's value is never shown again. --app, --project and --preview do not apply to it.";

/** `--branch`: a preview variable for one git branch. Checked before anything is read or sent. */
function branchOf(opts: Flags): string | undefined {
  if (opts.branch === undefined) return undefined;
  if (opts.shared) throw usageError("--branch does not apply to a shared variable.", "Leave --branch out, or drop --shared.");
  if (!opts.preview) throw usageError("--branch needs --preview: only a preview variable can be for one branch.", "Add --preview.");
  const r = branchNameSchema.safeParse(opts.branch);
  if (!r.success) throw usageError(`"${opts.branch}" is not a branch name: ${r.error.issues.map((i) => i.message).join(" ")}`, "Give the git branch name, for example feature/x.");
  return opts.branch;
}
const branchHelp = "--branch <name> (with --preview): the variable is for the preview of that git branch only. A preview of the branch gets this value; other previews get the general preview value of the same name. The branch's own value wins when both exist.";
const branchNote = (branch?: string) => (branch ? `, branch ${branch}` : "");

const kindOf =(opts: Flags) => (opts.preview ? "preview" : "production") as "production" | "preview";
const kindWord = (opts: Flags) => (opts.preview ? "preview" : "production");

async function readStdin(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text;
}

/** One trailing line break is the shell's (`echo`, an editor), not part of the value. */
const stripOneNewline = (s: string): string => s.replace(/\r?\n$/, "");

function readFile(ctx: Context, path: string): string {
  try {
    return readFileSync(resolve(ctx.cwd, path), "utf8");
  } catch {
    throw usageError(`Could not read "${path}".`, "Check the path and that this user may read the file.");
  }
}

/** Check against the API's own rules before sending. Messages carry names and reasons, never a value. */
function validate(variables: readonly EnvVarInput[]): void {
  const bad: string[] = [];
  for (const v of variables) {
    const r = envVarInputSchema.safeParse(v);
    if (!r.success) bad.push(`${v.key}: ${r.error.issues.map((i) => i.message).join(" ")}`);
  }
  if (bad.length) {
    throw usageError(`${bad.length === 1 ? "A variable is" : `${bad.length} variables are`} not acceptable, so nothing was sent.\n  ${bad.join("\n  ")}`, `Names use letters, digits and underscores; a value is at most ${envVarLimits.valueMaxBytes / 1024} KiB; ${reservedEnvVarKeys.join(", ")} is set by the platform.`);
  }
}

/** What a change prints: the variables without their values. */
const withoutValues = (items: readonly EnvVar[]) => items.map((v) => ({ ...v, value: undefined }));

const state = (v: { secret: boolean }) => (v.secret ? "secret" : "plain");

export default function register(program: Command, ctx: Context): void {
  const env = program.command("env").description("Environment variables of an app: list, set, import from a .env file, remove");

  const target = (cmd: Command): Command => cmd.option("--app <app>", "app slug or id (default: the app linked to this folder)").option("--preview", "the preview environment (shared by all previews) instead of production")
    .option("--shared", "an account-level shared variable instead of an app's own (the owner's; see below)")
    .option("--projects <slugs>", "with --shared: the projects it is linked to, comma separated (replaces the current links)")
    .option("--environments <list>", "with --shared: where it applies, production and/or preview, comma separated (default production)");

  const list = target(env.command("list").description("List the app's variables, by name"))
    .action(async (opts: Flags) => {
      if (opts.shared) {
        const res = await ctx.client().envSharedList({ signal: ctx.signal });
        return ctx.out.result(res, res.items.length
          ? renderTable(["KEY", "VALUE", "ENVIRONMENTS", "PROJECTS"], res.items.map((v) => [v.key, v.value ?? (v.secret ? "(secret, hidden)" : "-"), v.environments.join(","), v.projects.map((p) => p.slug).join(",") || "-"]), ctx.out.style)
          : `No shared variables. Add one: \`${wayIn.replace("--secret", "--shared --projects web")}\``);
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const kind = kindOf(opts);
      const res = await ctx.client().envList({ params: { project, app, kind }, signal: ctx.signal });
      // A BRANCH column only when some variable is for a branch, so a list without any looks as it always did.
      const withBranch = res.items.some((v) => v.branch);
      const table = res.items.length
        ? renderTable(
            withBranch ? ["KEY", "BRANCH", "VALUE", "UPDATED", "BY"] : ["KEY", "VALUE", "UPDATED", "BY"],
            res.items.map((v) => [v.key, ...(withBranch ? [v.branch ?? "-"] : []), v.value ?? (v.secret ? "(secret, hidden)" : "-"), v.updatedAt, actorLabel(v.updatedBy)]),
            ctx.out.style,
          )
        : `No ${kindWord(opts)} variables. Add one: \`${wayIn.replace("--secret", "")}\``;
      ctx.out.result(res, table);
    });
  helpAfter(
    list,
    [`${nd} env list`, `${nd} env list --preview --json`],
    [exitCodes.forbidden, exitCodes.notFound],
    [
      targetHelp,
      sharedHelp,
      "Needs at least the developer role. A plain value is shown. A secret shows `(secret, hidden)` unless the caller is an owner, a project admin, or holds the `secrets:read` scope, in which case its value is shown (and is in --json as `value`; hidden is `null`). Treat that output as secret.",
    ].join("\n"),
  );

  const set = target(env.command("set").description("Set one variable: create it, or replace the one with that name. The value comes from standard input or --from-file"))
    .argument("<key>", "the variable's name, for example DATABASE_URL")
    .argument("[extra...]", "not accepted: a value is never given on the command line")
    .option("--secret", "mark it secret: encrypted at rest, and its value shown only to those who may read secrets")
    .option("--from-file <path>", "read the value from this file instead of standard input")
    .option("--branch <name>", "with --preview: make it the value for the preview of this git branch only")
    .action(async (key: string, extra: string[], opts: Flags) => {
      const branch = branchOf(opts);
      if (key.includes("=") || extra.length) {
        throw usageError(
          "A value cannot be given on the command line, so nothing was sent. It would be kept in your shell history and in the logs of whatever copies the command.",
          `Pass it on standard input: \`${wayIn}\`, or from a file: \`${nd} env set KEY --from-file ./value.txt\`. For many variables use \`${nd} env import <file>\`.`,
        );
      }
      let value: string;
      if (opts.fromFile !== undefined) {
        value = stripOneNewline(readFile(ctx, opts.fromFile));
      } else {
        if (ctx.io.stdin.isTTY) ctx.out.info(`Reading the value of ${key} from standard input. Type it and press Ctrl-D (it is shown as you type; prefer \`${wayIn}\`).`);
        const raw = await readStdin(ctx.io.stdin);
        if (raw === "") throw usageError("Standard input was empty, so nothing was sent.", `Pipe the value in: \`${wayIn}\`, or use --from-file <path>.`);
        value = stripOneNewline(raw);
      }
      ctx.out.hide(value);
      const input: EnvVarInput = { key, value, ...(opts.secret && { secret: true }), ...(branch && { branch }) };
      validate([input]);
      if (opts.shared) {
        const res = await ctx.client().envSharedSet({ body: { ...input, ...sharedScope(opts) }, dryRun: ctx.dryRun, signal: ctx.signal });
        if ("dryRun" in res) return ctx.out.plan(res);
        return ctx.out.result({ ...res, items: res.items.map((v) => ({ ...v, value: undefined })) }, `Set the shared variable ${key} (${opts.secret ? "secret" : "plain"}). ${res.note}`);
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const params = { project, app, kind: kindOf(opts) };
      const res = await ctx.client().envSet({ params, body: input, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const v = res.items.find((i) => i.key === key) ?? res.items[0];
      ctx.out.result({ ...res, items: withoutValues(res.items) }, `Set ${key} (${v ? state(v) : opts.secret ? "secret" : "plain"}, ${kindWord(opts)}${branchNote(branch)}). ${res.note}`);
    });
  ctx.supportsDryRun(set);
  helpAfter(
    set,
    [wayIn, `printf %s "$VALUE" | ${nd} env set LOG_LEVEL --preview`, `printf %s "$VALUE" | ${nd} env set API_URL --preview --branch feature/x`, `${nd} env set TLS_KEY --secret --from-file ./key.pem --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    [
      valueRule,
      "One line break at the end of the input is dropped (so `echo` works); use `printf %s` to be exact. `KEY=value` or a second argument is refused with a usage error (exit 2).",
      "Leave --secret out to keep what the variable is now (a new one is plain). Replacing a secret needs no right to read it: the old value is never shown. Needs the `deploy` scope.",
      targetHelp,
      sharedHelp,
      branchHelp,
      "--dry-run checks the value and shows what would change; nothing is saved.",
    ].join("\n"),
  );

  const imp = target(env.command("import").description("Set every variable in a .env file in one call: all are set, or none"))
    .argument("<file>", "a .env file: KEY=value lines, # comments, an `export ` prefix, quoted values")
    .option("--secret", "mark every variable in the file secret")
    .option("--branch <name>", "with --preview: make them the values for the preview of this git branch only")
    .action(async (file: string, opts: Flags) => {
      const branch = branchOf(opts);
      const parsed = parseDotenv(readFile(ctx, file));
      ctx.out.hide(...parsed.variables.map((v) => v.value));
      if (parsed.problems.length) {
        throw usageError(
          `${file} has lines that are not KEY=value, so nothing was sent:\n${parsed.problems.slice(0, 10).map((p) => `  line ${p.line}: ${p.reason}`).join("\n")}`,
          "Fix those lines. Comments start with #; values with spaces or # can be put in quotes.",
        );
      }
      if (!parsed.variables.length) throw usageError(`${file} has no variables, so nothing was sent.`, "A line looks like KEY=value.");
      if (parsed.variables.length > envVarLimits.perAppAndKind) {
        throw usageError(`${file} has ${parsed.variables.length} variables; one call takes at most ${envVarLimits.perAppAndKind}.`, "Split the file.");
      }
      const variables: EnvVarInput[] = parsed.variables.map((v) => ({ ...v, ...(opts.secret && { secret: true }), ...(branch && { branch }) }));
      validate(variables);
      if (parsed.repeated.length) ctx.out.warn(`${parsed.repeated.join(", ")} appear more than once in ${file}; the last value is used.`);
      if (opts.shared) {
        const scope = sharedScope(opts);
        const res = await ctx.client().envSharedSetMany({ body: { variables: variables.map((v) => ({ ...v, ...scope })) }, dryRun: ctx.dryRun, signal: ctx.signal });
        if ("dryRun" in res) return ctx.out.plan(res);
        return ctx.out.result({ ...res, items: res.items.map((v) => ({ ...v, value: undefined })) }, `Set ${variables.length} shared variable${variables.length === 1 ? "" : "s"}: ${variables.map((v) => v.key).join(", ")}. ${res.note}`);
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const res = await ctx.client().envSetMany({ params: { project, app, kind: kindOf(opts) }, body: { variables }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const keys = variables.map((v) => v.key);
      ctx.out.result(
        { ...res, set: keys.length, keys, items: withoutValues(res.items) },
        `Set ${keys.length} ${kindWord(opts)}${branchNote(branch)} variable${keys.length === 1 ? "" : "s"}${opts.secret ? " (all secret)" : ""}: ${keys.join(", ")}. ${res.note}`,
      );
    });
  ctx.supportsDryRun(imp);
  helpAfter(
    imp,
    [`${nd} env import .env.production`, `${nd} env import .env --secret --preview --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation],
    [
      "Reads KEY=value lines, blank lines, # comments, an `export ` prefix, \"double quoted\" values (with \\n \\\" \\\\ escapes, possibly over several lines), 'single quoted' values (literal), and a trailing ` # comment` on an unquoted value. A name that appears twice keeps its last value. Sent as one call: if any variable is refused, none is set. Variables not in the file are kept. At most 500.",
      "Without --secret the variables are plain, or keep what they are now if they exist. With --secret every one is a secret. Replacing a secret needs no right to read it. Needs the `deploy` scope.",
      "The file's values are never printed, and a bad line is reported by its number only.",
      branchHelp,
      targetHelp,
      sharedHelp,
    ].join("\n"),
  );

  const rm = target(env.command("rm").description("Remove a variable (one that does not exist is not found, exit 5)"))
    .argument("<key>", "the variable's name")
    .option("--yes", "do not ask first (a terminal asks you to type the name; with no terminal it never asks)")
    .option("--branch <name>", "with --preview: remove the variable for this git branch (without it, the general one)")
    .action(async (key: string, opts: Flags) => {
      const branch = branchOf(opts);
      if (key.includes("=")) throw usageError("Give the name only: `env rm KEY`.", `\`${nd} env list\` shows the names.`);
      if (opts.shared) {
        const client = ctx.client();
        if (ctx.dryRun) return ctx.out.plan(await client.envSharedDelete({ params: { key }, dryRun: true, signal: ctx.signal }));
        if (needsPrompt(ctx, { yes: opts.yes, what: `the shared variable ${key}`, command: `env rm ${key} --shared` })) {
          await confirmByName(ctx, { prompt: `Remove the shared variable ${key} from every project it is linked to? Type its name to confirm:`, accept: [key] });
        }
        const res = await client.envSharedDelete({ params: { key }, signal: ctx.signal });
        return ctx.out.result(res, `Removed the shared variable ${res.key}. ${res.note}`);
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app, { guess: canPrompt(ctx) });
      const params = { project, app, kind: kindOf(opts), key };
      const query = branch ? { branch } : {};
      const client = ctx.client();
      if (ctx.dryRun) return ctx.out.plan(await client.envDelete({ params, query, dryRun: true, signal: ctx.signal }));
      if (needsPrompt(ctx, { yes: opts.yes, what: `the ${kindWord(opts)} variable ${key}${branchNote(branch)}`, command: `env rm ${key}${opts.preview ? " --preview" : ""}${branch ? ` --branch ${branch}` : ""}` })) {
        await confirmByName(ctx, { prompt: `Remove the ${kindWord(opts)} variable ${key}${branch ? ` for branch ${branch}` : ""}? Type its name to confirm:`, accept: [key] });
      }
      const res = await client.envDelete({ params, query, signal: ctx.signal });
      ctx.out.result(res, `Removed ${res.key} (${res.kind}${branchNote(res.branch ?? undefined)}). ${res.note}`);
    });
  ctx.supportsDryRun(rm);
  helpAfter(
    rm,
    [`${nd} env rm OLD_KEY`, `${nd} env rm OLD_KEY --preview --yes`, `${nd} env rm API_URL --preview --branch feature/x --yes`, `${nd} env rm OLD_KEY --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound],
    [
      "Removing a variable cannot be undone (its value is gone). A terminal asks you to type the name; with no terminal, or with --json, it never asks and needs --yes (without it: usage error, exit 2). Removing a secret needs a project admin, the owner, or a token with `secrets:read`. Needs the `deploy` scope.",
      targetHelp,
      sharedHelp,
    ].join("\n"),
  );
}
