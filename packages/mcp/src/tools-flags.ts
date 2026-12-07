import { flagLimits, flagRuleInputSchema, flagRolloutSchema, flagSlugSchema, flagVariantSchema } from "@onenomad/schema/entities/flag";
import { flagTypes } from "@onenomad/schema/flags/evaluate";
import { z } from "zod";
import { project, flagRef, flagEnvironment, tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// Feature flags.
export const flagTools: ToolDef[] = [
    tool({
      name: "list_flags", title: "List feature flags", ops: ["flagsList"], input: z.object({ project, archived: z.boolean().optional().describe("Also list archived flags.") }),
      description: "List a project's feature flags with their variants and their settings (on or off, off variant, fallthrough, rules, rollout) in production and preview. Needs the `flags:read` scope. Returns `{ items, limit }`.",
      run: async (a, { client, signal }) => {
        const l = await client.flagsList({ params: { project: a.project }, ...(a.archived && { query: { archived: true } }), signal });
        return read(l, `${plural(l.items.length, "flag")} (at most ${l.limit})${l.items.map((f) => `\n${f.slug} ${f.type}${f.archivedAt ? " archived" : ""}: ${f.environments.map((e) => `${e.environment} ${e.enabled ? "on" : "off"}`).join(", ")}`).join("")}`);
      },
    }),
    tool({
      name: "get_flag", title: "Show a feature flag", ops: ["flagsGet"], input: z.object({ project, flag: flagRef }),
      description: "One flag with its variants and its full settings in each environment: the ordered rules (with their ids) and the rollout. Needs the `flags:read` scope.",
      run: async (a, { client, signal }) => {
        const f = await client.flagsGet({ params: { project: a.project, flag: a.flag }, signal });
        return read(f, `${f.slug} (${f.type}): ${f.environments.map((e) => `${e.environment} ${e.enabled ? "on" : "off"}, ${plural(e.rules.length, "rule")}${e.rollout ? ", rollout" : ""}`).join("; ")}.`);
      },
    }),
    tool({
      name: "create_flag", title: "Create a feature flag", ops: ["flagsCreate"],
      input: z.object({
        project, slug: flagSlugSchema, type: z.enum(flagTypes), description: z.string().max(flagLimits.descriptionMax).optional(),
        variants: z.array(flagVariantSchema).optional().describe("Left out for a boolean flag (`off` is false, `on` is true). Needed for the other types: each variant's value is of the flag's type."),
        off_variant: z.string().optional().describe("What it serves while off. Default: the first variant."), fallthrough: z.string().optional().describe("What it serves when on and no rule applies. Default: the second variant."),
      }),
      description: "Create a feature flag, off in production and preview. Then change it with configure_flag. At most 200 per project; a slug stays taken after archiving. Needs the developer role and the `flags:write` scope. Use `dry_run: true` to check the input first.",
      run: async (a, { client, signal }) => written(await client.flagsCreate({ params: { project: a.project }, body: dropUndefined({ slug: a.slug, type: a.type, description: a.description, variants: a.variants, offVariant: a.off_variant, fallthrough: a.fallthrough }), dryRun: dry(a), signal }),
        (f) => `Created ${f.slug} (${f.type}), off in production and preview.`),
    }),
    tool({
      name: "update_flag", title: "Change a feature flag's description or variants", ops: ["flagsUpdate"], idempotent: true,
      input: z.object({ project, flag: flagRef, description: z.string().max(flagLimits.descriptionMax).optional(), variants: z.array(flagVariantSchema).optional().describe("The whole list, replacing the old one. A variant that an off value, fallthrough, rule or rollout uses cannot be left out.") }),
      description: "Change a flag's description, or replace its variants. The type and slug never change. Needs the developer role and the `flags:write` scope.",
      run: async (a, { client, signal }) => written(await client.flagsUpdate({ params: { project: a.project, flag: a.flag }, body: dropUndefined({ description: a.description, variants: a.variants }), dryRun: dry(a), signal }), (f) => `Updated ${f.slug}.`),
    }),
    tool({
      name: "configure_flag", title: "Change a feature flag in one environment", ops: ["flagsEnvironmentUpdate"], idempotent: true,
      input: z.object({
        project, flag: flagRef, environment: flagEnvironment,
        enabled: z.boolean().optional().describe("Off serves `off_variant` to everyone and ignores rules and rollout."),
        off_variant: z.string().optional(), fallthrough: z.string().optional().describe("Served when on and no rule matched and there is no rollout (or the context lacks the rollout's key)."),
        rules: z.array(flagRuleInputSchema).optional().describe("The whole ordered list, replacing the old; the first rule that matches decides. Leave out `id` for a new rule. Operators: is, is_not, one_of, contains, starts_with, greater_than, less_than, semver_equal, semver_greater, semver_less. Values are compared as text."),
        rollout: flagRolloutSchema.nullable().optional().describe("After the rules: `{ by, split: [{ variant, percent }] }` with percentages adding up to 100, by a stable attribute (default `userId`). Null removes it."),
      }),
      description: "Turn a flag on or off in an environment and change its off variant, fallthrough, rules or percentage rollout. Fields left out are kept. Apps see the change within seconds, with no redeploy. Needs the developer role and the `flags:write` scope. Use `dry_run: true` first for a change to production.",
      run: async (a, { client, signal }) => written(await client.flagsEnvironmentUpdate({
        params: { project: a.project, flag: a.flag, environment: a.environment },
        body: dropUndefined({ enabled: a.enabled, offVariant: a.off_variant, fallthrough: a.fallthrough, rules: a.rules, rollout: a.rollout }), dryRun: dry(a), signal,
      }), (f) => `${f.slug} in ${a.environment}: ${f.environments.find((e) => e.environment === a.environment)?.enabled ? "on" : "off"}. Apps see it within seconds.`),
    }),
    tool({
      name: "archive_flag", title: "Archive a feature flag", ops: ["flagsArchive"], destructive: true, idempotent: true, input: z.object({ project, flag: flagRef }),
      description: "Archive a flag: apps stop receiving it at once (their code falls back to its default) and it cannot be changed. Its slug stays taken; unarchive_flag brings it back. Needs the developer role and the `flags:write` scope. Call with `dry_run: true` first.",
      run: async (a, { client, signal }) => written(await client.flagsArchive({ params: { project: a.project, flag: a.flag }, dryRun: dry(a), signal }), (f) => `Archived ${f.slug}.`),
    }),
    tool({
      name: "unarchive_flag", title: "Bring back an archived feature flag", ops: ["flagsUnarchive"], idempotent: true, input: z.object({ project, flag: flagRef }),
      description: "Bring an archived flag back with the settings it had; apps receive it again. Needs the developer role and the `flags:write` scope.",
      run: async (a, { client, signal }) => written(await client.flagsUnarchive({ params: { project: a.project, flag: a.flag }, dryRun: dry(a), signal }), (f) => `Unarchived ${f.slug}.`),
    }),
    tool({
      name: "evaluate_flags", title: "Evaluate feature flags for a context", ops: ["flagsEvaluate"], reads: true,
      input: z.object({
        project, environment: flagEnvironment, flags: z.array(z.string()).optional().describe("Only these slugs. Default: every flag that is not archived."),
        context: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Attributes of whoever is asking, for example `{ \"userId\": \"u_1\", \"plan\": \"pro\" }`."),
      }),
      description: "Say what each flag serves for a context in an environment, and why (`off`, `rule` with its id, `rollout`, `fallthrough`, or `error`): the same answer an app's SDK computes. Changes nothing. Needs the `flags:read` scope. Returns `{ environment, results }`.",
      run: async (a, { client, signal }) => {
        const r = await client.flagsEvaluate({ body: dropUndefined({ project: a.project, environment: a.environment, context: a.context ?? {}, flags: a.flags }), signal });
        return read(r, `${plural(r.results.length, "flag")} in ${r.environment}${r.results.map((e) => `\n${e.slug} = ${JSON.stringify(e.value)} (${e.variant ?? "-"}, ${e.reason}${e.ruleId ? ` ${e.ruleId}` : ""})`).join("")}`);
      },
    }),
];
