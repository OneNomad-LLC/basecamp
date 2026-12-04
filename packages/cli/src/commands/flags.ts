import { environmentKinds, type EnvironmentKind } from "@onenomad/schema/entities/environment";
import type { Flag, FlagEnvironment } from "@onenomad/schema/entities/flag";
import { flagOperators, flagTypes, ROLLOUT_KEY_DEFAULT, type FlagOperator, type FlagType } from "@onenomad/schema/flags/evaluate";
import type { Command } from "commander";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveProject } from "../resolve.ts";

// Feature flags (F-flags, task 8.5): a flag per project with settings in production and preview. Apps read them with their own flags token and the SDK;
// this is how a person (or a script) creates and changes them, and asks what a context would get.

interface Flags {
  env?: string; type?: string; description?: string; variant?: string[]; offVariant?: string; fallthrough?: string; archived?: boolean; undo?: boolean;
  on?: boolean; off?: boolean; attribute?: string; operator?: string; value?: string[]; id?: string; position?: string; split?: string; by?: string; clear?: boolean;
  context?: string[];
}

interface RuleFlags extends Omit<Flags, "variant"> { variant: string }

const scopeHelp = "The project comes from --project, then CAMP_PROJECT. Reading needs a token with the `flags:read` scope; changing needs the developer role and `flags:write` (which also reads). Both are elevated scopes, off by default.";

function environment(raw: string | undefined, fallback?: EnvironmentKind): EnvironmentKind {
  const value = raw ?? fallback;
  if (!value) throw usageError("Say which environment: --env production or --env preview.", "A flag has its own settings in each.");
  if (!(environmentKinds as readonly string[]).includes(value)) throw usageError(`--env must be production or preview, not "${value}".`);
  return value as EnvironmentKind;
}

/** `name=value`, the value read as the flag's type: true/false, a number, text, or (for json) JSON. */
function variantOf(raw: string, type: FlagType): { name: string; value: unknown } {
  const at = raw.indexOf("=");
  if (at < 1) throw usageError(`"${raw}" is not a variant. A variant is name=value, for example --variant small=10.`);
  const name = raw.slice(0, at), text = raw.slice(at + 1);
  try {
    if (type === "boolean") {
      if (text !== "true" && text !== "false") throw new Error("not a boolean");
      return { name, value: text === "true" };
    }
    if (type === "number") {
      if (text.trim() === "" || !Number.isFinite(Number(text))) throw new Error("not a number");
      return { name, value: Number(text) };
    }
    return { name, value: type === "json" ? JSON.parse(text) : text };
  } catch {
    throw usageError(`The variant "${name}" is not a ${type} value ("${text}").`, type === "json" ? "Give valid JSON, quoted for your shell." : `A ${type} flag's variants are ${type} values.`);
  }
}

const show = (v: unknown) => (typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v));
const split = (e: FlagEnvironment) => (e.rollout ? e.rollout.split.filter((s) => s.percent > 0).map((s) => `${s.percent}% ${s.variant}`).join(", ") : "");
const summary = (e: FlagEnvironment) =>
  e.enabled
    ? ["on", ...(e.rules.length ? [`${e.rules.length} rule${e.rules.length === 1 ? "" : "s"}`] : []), ...(e.rollout ? [`rollout ${split(e)} by ${e.rollout.by}`] : [`serves ${e.fallthrough}`])].join(", ")
    : `off (serves ${e.offVariant})`;
const envOf = (f: Flag, kind: EnvironmentKind) => f.environments.find((e) => e.environment === kind)!;

function describe(f: Flag): string {
  const lines = [`${f.slug}  ${f.type}${f.archivedAt ? "  (archived)" : ""}`, ...(f.description ? [f.description] : []), "", "Variants:", ...f.variants.map((v) => `  ${v.name} = ${show(v.value)}`)];
  for (const e of f.environments) {
    lines.push("", `${e.environment}: ${summary(e)}`, `  off variant: ${e.offVariant}, fallthrough: ${e.fallthrough}`);
    e.rules.forEach((r, i) => lines.push(`  rule ${i + 1} [${r.id}]: ${r.attribute} ${r.operator} ${r.values.map(String).join(" | ")} -> ${r.variant}`));
    if (e.rollout) lines.push(`  rollout by ${e.rollout.by}: ${split(e)}`);
  }
  return lines.join("\n");
}

/** `plan=pro` pairs as a context. Values stay text: rules compare as text and read numbers from it. */
function contextOf(pairs: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of pairs ?? []) {
    const at = p.indexOf("=");
    if (at < 1) throw usageError(`"${p}" is not a context attribute. Write name=value, for example --context userId=u_1.`);
    out[p.slice(0, at)] = p.slice(at + 1);
  }
  return out;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

export default function register(program: Command, ctx: Context): void {
  const flags = program.command("flags").description("Feature flags: change what an app does without a deploy, for everyone, for some rules, or for a share of users");
  const envOption = (cmd: Command, what = "the environment: production or preview"): Command => cmd.option("--env <environment>", what);

  const ls = flags.command("ls").description("List the project's flags and what each does in production and preview")
    .option("--archived", "include archived flags")
    .action(async (opts: Flags) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().flagsList({ params: { project }, ...(opts.archived && { query: { archived: true } }), signal: ctx.signal });
      if (res.items.length === 0) return ctx.out.result(res, `No flags. Make one: \`${nd} flags create new-checkout --type boolean\``);
      ctx.out.result(res, [
        renderTable(["SLUG", "TYPE", "PRODUCTION", "PREVIEW"], res.items.map((f) => [f.archivedAt ? `${f.slug} (archived)` : f.slug, f.type, summary(envOf(f, "production")), summary(envOf(f, "preview"))]), ctx.out.style),
        `${res.items.length} of at most ${res.limit} flags.`,
      ].join("\n"));
    });
  helpAfter(ls, [`${nd} flags ls`, `${nd} flags ls --archived --json`], [exitCodes.forbidden, exitCodes.notFound], scopeHelp);

  const create = flags.command("create").description("Create a flag, off in production and preview")
    .argument("<slug>", "what the app asks for, for example new-checkout (lowercase letters, digits, dashes, underscores)")
    .option("--type <type>", `one of ${flagTypes.join(", ")} (default boolean)`)
    .option("--description <text>", "what the flag is for")
    .option("--variant <name=value>", "a variant, repeatable; a boolean flag has off=false and on=true already", collect)
    .option("--off-variant <name>", "what it serves while off (default: the first variant)")
    .option("--fallthrough <name>", "what it serves when on and no rule applies (default: the second variant)")
    .action(async (slug: string, opts: Flags) => {
      const type = (opts.type ?? "boolean") as FlagType;
      if (!flagTypes.includes(type)) throw usageError(`--type must be one of ${flagTypes.join(", ")}, not "${opts.type}".`);
      if (type !== "boolean" && !opts.variant?.length) throw usageError(`A ${type} flag needs its variants, so nothing was sent.`, `Add some: --variant small=10 --variant large=100.`);
      const project = await resolveProject(ctx);
      const body = {
        slug, type, ...(opts.description !== undefined && { description: opts.description }),
        ...(opts.variant?.length && { variants: opts.variant.map((v) => variantOf(v, type)) }),
        ...(opts.offVariant && { offVariant: opts.offVariant }), ...(opts.fallthrough && { fallthrough: opts.fallthrough }),
      };
      const res = await ctx.client().flagsCreate({ params: { project }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, [`Created ${res.slug} (${res.type}), off in production and preview.`, `Turn it on: \`${nd} flags set ${res.slug} --env production --on\``].join("\n"));
    });
  ctx.supportsDryRun(create);
  helpAfter(
    create,
    [`${nd} flags create new-checkout`, `${nd} flags create plan-limit --type number --variant small=10 --variant large=100`, `${nd} flags create banner --type string --variant none= --variant sale="50% off" --dry-run`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["A boolean flag gets the variants off (false) and on (true). A slug stays taken even after the flag is archived. At most 200 flags per project (exit 11 past that).", scopeHelp].join("\n"),
  );

  const get = flags.command("get").description("Show a flag: its variants and its settings in each environment")
    .argument("<slug>", "the flag's slug or id")
    .action(async (slug: string) => {
      const project = await resolveProject(ctx);
      const res = await ctx.client().flagsGet({ params: { project, flag: slug }, signal: ctx.signal });
      ctx.out.result(res, describe(res));
    });
  helpAfter(get, [`${nd} flags get new-checkout`, `${nd} flags get new-checkout --json`], [exitCodes.forbidden, exitCodes.notFound], scopeHelp);

  const set = envOption(flags.command("set").description("Turn a flag on or off in an environment, and choose what it serves while off and by default"))
    .argument("<slug>", "the flag's slug or id")
    .option("--on", "turn it on: apply its rules and rollout, else serve the fallthrough")
    .option("--off", "turn it off: everyone gets the off variant")
    .option("--off-variant <name>", "the variant served while off")
    .option("--fallthrough <name>", "the variant served when on and no rule or rollout decides")
    .action(async (slug: string, opts: Flags) => {
      if (opts.on && opts.off) throw usageError("--on and --off together say nothing, so nothing was sent.", "Pass one of them.");
      const env = environment(opts.env);
      const body = { ...(opts.on && { enabled: true }), ...(opts.off && { enabled: false }), ...(opts.offVariant && { offVariant: opts.offVariant }), ...(opts.fallthrough && { fallthrough: opts.fallthrough }) };
      if (Object.keys(body).length === 0) throw usageError("Nothing to change, so nothing was sent.", "Pass --on, --off, --off-variant or --fallthrough.");
      const project = await resolveProject(ctx);
      const res = await ctx.client().flagsEnvironmentUpdate({ params: { project, flag: slug, environment: env }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.slug} in ${env}: ${summary(envOf(res, env))}. Apps see it within seconds; nothing is redeployed.`);
    });
  ctx.supportsDryRun(set);
  helpAfter(
    set,
    [`${nd} flags set new-checkout --env production --on`, `${nd} flags set new-checkout --env preview --off`, `${nd} flags set banner --env production --fallthrough sale`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["Fields not given are kept. An archived flag cannot be changed (exit 11).", scopeHelp].join("\n"),
  );

  /** Reads the flag, lets `change` edit the environment's rule list, and sends the new list. */
  async function changeRules(slug: string, opts: { env?: string }, change: (rules: FlagEnvironment["rules"]) => FlagEnvironment["rules"]) {
    const env = environment(opts.env);
    const project = await resolveProject(ctx);
    const client = ctx.client();
    const current = await client.flagsGet({ params: { project, flag: slug }, signal: ctx.signal });
    const res = await client.flagsEnvironmentUpdate({ params: { project, flag: slug, environment: env }, body: { rules: change(envOf(current, env).rules) }, dryRun: ctx.dryRun, signal: ctx.signal });
    return { res, env };
  }

  const rule = flags.command("rule").description("Targeting rules, tried in order: the first that matches decides what the caller gets");
  const ruleAdd = envOption(rule.command("add").description("Add a rule: when an attribute of the context matches, serve a variant"))
    .argument("<slug>", "the flag's slug or id")
    .requiredOption("--attribute <name>", "the context attribute to look at, for example plan")
    .requiredOption("--operator <operator>", `one of ${flagOperators.join(", ")}`)
    .option("--value <value>", "a value to compare with; repeat for one_of, contains and starts_with", collect)
    .requiredOption("--variant <name>", "the variant served when it matches")
    .option("--id <id>", "a name for the rule (default: made up)")
    .option("--position <n>", "where in the order, 1 is first (default: last)")
    .action(async (slug: string, opts: RuleFlags) => {
      if (!flagOperators.includes(opts.operator as FlagOperator)) throw usageError(`"${opts.operator}" is not an operator.`, `Use one of ${flagOperators.join(", ")}.`);
      if (!opts.value?.length) throw usageError("A rule needs a value to compare with, so nothing was sent.", "Add --value <value> (repeat it for several).");
      const position = opts.position === undefined ? undefined : Number(opts.position);
      if (position !== undefined && (!Number.isInteger(position) || position < 1)) throw usageError(`--position must be a whole number from 1, not "${opts.position}".`);
      const added = { ...(opts.id && { id: opts.id }), attribute: opts.attribute!, operator: opts.operator as FlagOperator, values: opts.value, variant: opts.variant };
      const { res, env } = await changeRules(slug, opts, (rules) => {
        const next = [...rules] as (typeof rules[number] | typeof added)[];
        next.splice(position === undefined ? next.length : position - 1, 0, added);
        return next as typeof rules;
      });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.slug} in ${env} now has ${envOf(res, env).rules.length} rule${envOf(res, env).rules.length === 1 ? "" : "s"}. Apps see it within seconds.`);
    });
  ctx.supportsDryRun(ruleAdd);
  helpAfter(
    ruleAdd,
    [`${nd} flags rule add new-checkout --env production --attribute plan --operator one_of --value pro --value team --variant on`, `${nd} flags rule add new-checkout --env production --attribute appVersion --operator semver_greater --value 2.0.0 --variant on --position 1`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    ["Values are compared as text; greater_than and less_than read numbers; semver_* read versions such as 1.4.0. A context that lacks the attribute matches nothing (except is_not). Rules are tried in order, then the rollout, then the fallthrough.", scopeHelp].join("\n"),
  );

  const ruleRm = envOption(rule.command("rm").description("Remove a rule"))
    .argument("<slug>", "the flag's slug or id")
    .argument("<rule>", "the rule's id, as `flags get` shows it")
    .action(async (slug: string, id: string, opts: Flags) => {
      const { res, env } = await changeRules(slug, opts, (rules) => {
        if (!rules.some((r) => r.id === id)) throw usageError(`${slug} has no rule "${id}" in ${environment(opts.env)}.`, `\`${nd} flags get ${slug}\` shows the rule ids.`);
        return rules.filter((r) => r.id !== id);
      });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Removed ${id}. ${res.slug} in ${env} now has ${envOf(res, env).rules.length} rule${envOf(res, env).rules.length === 1 ? "" : "s"}.`);
    });
  ctx.supportsDryRun(ruleRm);
  helpAfter(ruleRm, [`${nd} flags rule rm new-checkout r_1a2b3c4d --env production`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], scopeHelp);

  const rollout = envOption(flags.command("rollout").description("Serve variants to a percentage of callers: the same caller always lands in the same share"))
    .argument("<slug>", "the flag's slug or id")
    .option("--split <variant=percent,...>", "for example on=30,off=70; the percentages add up to 100")
    .option("--by <attribute>", `the context attribute that picks a caller's share (default ${ROLLOUT_KEY_DEFAULT})`)
    .option("--clear", "remove the rollout")
    .action(async (slug: string, opts: Flags) => {
      if (opts.clear && opts.split) throw usageError("--clear and --split together say nothing, so nothing was sent.", "Pass one of them.");
      if (!opts.clear && !opts.split) throw usageError("Say how to split, or --clear to remove the rollout.", "For example --split on=30,off=70.");
      const env = environment(opts.env);
      const body = {
        rollout: opts.clear ? null : {
          ...(opts.by && { by: opts.by }),
          split: opts.split!.split(",").map((part) => {
            const [variant, pct] = part.split("=");
            const percent = Number(pct);
            if (!variant || pct === undefined || pct.trim() === "" || !Number.isFinite(percent)) throw usageError(`"${part}" is not variant=percent, for example on=30.`);
            return { variant: variant.trim(), percent };
          }),
        },
      } as never;
      const project = await resolveProject(ctx);
      const res = await ctx.client().flagsEnvironmentUpdate({ params: { project, flag: slug, environment: env }, body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `${res.slug} in ${env}: ${summary(envOf(res, env))}. A rollout applies when the flag is on and no rule matched.`);
    });
  ctx.supportsDryRun(rollout);
  helpAfter(
    rollout,
    [`${nd} flags rollout new-checkout --env production --split on=10,off=90`, `${nd} flags rollout new-checkout --env production --split on=50,off=50 --by orgId`, `${nd} flags rollout new-checkout --env production --clear`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.conflict],
    [`A caller's share comes from a hash of the flag's slug and the value of the --by attribute (default ${ROLLOUT_KEY_DEFAULT}), so it is stable, and a different flag shuffles callers differently. A context without that attribute gets the fallthrough.`, scopeHelp].join("\n"),
  );

  const archive = flags.command("archive").description("Archive a flag: apps stop receiving it and it can no longer be changed")
    .argument("<slug>", "the flag's slug or id")
    .option("--undo", "bring an archived flag back, with the settings it had")
    .action(async (slug: string, opts: Flags) => {
      const project = await resolveProject(ctx);
      const client = ctx.client();
      const params = { project, flag: slug };
      const res = opts.undo
        ? await client.flagsUnarchive({ params, dryRun: ctx.dryRun, signal: ctx.signal })
        : await client.flagsArchive({ params, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, opts.undo ? `${res.slug} is back, with the settings it had.` : `Archived ${res.slug}. Apps stop receiving it at once (their code falls back to its default). Bring it back with \`${nd} flags archive ${res.slug} --undo\`.`);
    });
  ctx.supportsDryRun(archive);
  helpAfter(archive, [`${nd} flags archive old-experiment`, `${nd} flags archive old-experiment --undo`, `${nd} flags archive old-experiment --dry-run`], [exitCodes.forbidden, exitCodes.notFound], ["The slug stays taken.", scopeHelp].join("\n"));

  const evalCmd = envOption(flags.command("eval").description("Say what flags serve for a context, and why"), "the environment: production or preview (default production)")
    .argument("[slugs...]", "only these flags (default: all)")
    .option("--context <name=value>", "an attribute of the caller, repeatable, for example --context userId=u_1 --context plan=pro", collect)
    .action(async (slugs: string[], opts: Flags) => {
      const env = environment(opts.env, "production");
      const project = await resolveProject(ctx);
      const res = await ctx.client().flagsEvaluate({ body: { project, environment: env, context: contextOf(opts.context), ...(slugs.length && { flags: slugs }) }, signal: ctx.signal });
      if (res.results.length === 0) return ctx.out.result(res, "The project has no flags to evaluate.");
      ctx.out.result(res, renderTable(["FLAG", "VALUE", "VARIANT", "WHY"], res.results.map((r) => [r.slug, show(r.value), r.variant ?? "-", r.reason === "rule" ? `rule ${r.ruleId}` : r.error ? `error: ${r.error}` : r.reason]), ctx.out.style));
    });
  helpAfter(
    evalCmd,
    [`${nd} flags eval --env production --context userId=u_1 --context plan=pro`, `${nd} flags eval new-checkout --context userId=u_2 --json`],
    [exitCodes.forbidden, exitCodes.notFound, exitCodes.usage],
    ["Runs the same evaluator an app's SDK runs on the same definitions, on the server. Changes nothing.", scopeHelp].join("\n"),
  );
}
