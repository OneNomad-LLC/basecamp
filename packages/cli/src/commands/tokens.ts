import { tokenScopes, tokenScopeSchema, type TokenListItem, type TokenScope } from "@nomad-deploy/schema/entities/token";
import { idPrefixes, isId, type Id } from "@nomad-deploy/schema/ids";
import type { Command } from "commander";
import { parseDurationMs } from "../duration.ts";
import { envNames } from "../config.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";

// One honest sentence in every command's help: a token needs the elevated scope (Q-8).
const sessionOnly =
  "A browser session may always do this. A CLI token needs the elevated scope tokens:manage (off by default; the owner grants it when approving a login, or when creating the token in the dashboard); without it the server answers `missing_scope`. A token can create only tokens that hold no more than it does (its scopes, projects and expiry), and can list and revoke only its own user's tokens.";

/** `30d`, `12h`, `2w` or `90m` counted from now, or a date such as 2027-03-01 or 2027-03-01T12:00:00Z. Returns an ISO timestamp. */
export function parseExpiry(raw: string, now: Date): string {
  const ahead = parseDurationMs(raw, "mhdw");
  const at = ahead !== null ? new Date(now.getTime() + ahead) : new Date(raw.trim());
  if (Number.isNaN(at.getTime())) {
    throw usageError(`--expires "${raw}" is not a date or a duration.`, "Use a duration such as 30d, 12h or 2w, or a date such as 2027-03-01 (UTC).");
  }
  return at.toISOString();
}

const scopeList = (raw: readonly string[]): TokenScope[] =>
  raw.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean).map((s) => {
    const parsed = tokenScopeSchema.safeParse(s);
    if (!parsed.success) throw usageError(`"${s}" is not a token scope.`, `The scopes are ${tokenScopes.join(", ")}. Leave --scope out for the defaults (deploy, logs:read, rollback).`);
    return parsed.data;
  });

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

const columns = [
  { header: "NAME", value: (t: TokenListItem) => t.name },
  { header: "ID", value: (t: TokenListItem) => t.id },
  { header: "SCOPES", value: (t: TokenListItem) => t.scopes.join(",") },
  { header: "PROJECTS", value: (t: TokenListItem) => (t.projectIds ? t.projectIds.join(",") : "all") },
  { header: "LAST USED", value: (t: TokenListItem) => t.lastUsedAt ?? "never" },
  { header: "EXPIRES", value: (t: TokenListItem) => t.expiresAt ?? "never" },
  { header: "STATE", value: (t: TokenListItem) => (t.revokedAt ? "revoked" : t.expiresAt && Date.parse(t.expiresAt) <= Date.now() ? "expired" : "active") },
];

export default function register(program: Command, ctx: Context): void {
  const tokens = program.command("tokens").description("Create, list and revoke access tokens for agents and scripts");

  const create = tokens
    .command("create")
    .description("Create an access token. Its secret is printed once and cannot be shown again")
    .requiredOption("--name <name>", "what the token is for, for example ci or my-agent")
    .option("--scope <scope>", "a scope to grant; repeat it or separate with commas (default: deploy, logs:read, rollback)", collect)
    .option("--for-project <id>", "limit the token to this project; repeat for several (the global --project flag also works, once)", collect)
    .option("--expires <when>", "when it stops working: a duration such as 30d, or a date such as 2027-03-01 (default: never)")
    .action(async (opts: { name: string; scope?: string[]; forProject?: string[]; expires?: string }) => {
      const scopes = opts.scope ? scopeList(opts.scope) : undefined;
      // The global --project flag is the same flag: commander gives it to the program, so it counts as one more project here.
      const refs = [...new Set([...(opts.forProject ?? []), ...(ctx.flags.project ? [ctx.flags.project] : [])])];
      const client = ctx.client();
      const projectIds: string[] = [];
      for (const ref of refs) {
        // The token API takes ids; a slug is looked up. An id is sent as given and the server checks it.
        projectIds.push(isId(ref, idPrefixes.project) ? ref : (await client.projectsGet({ params: { project: ref }, signal: ctx.signal })).id);
      }
      const body = {
        name: opts.name,
        ...(scopes && { scopes }),
        ...(projectIds.length && { projectIds: projectIds as Array<Id<typeof idPrefixes.project>> }),
        ...(opts.expires !== undefined && { expiresAt: parseExpiry(opts.expires, ctx.now()) }),
      };
      const res = await client.tokensCreate({ body, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      const { secret, ...token } = res;
      ctx.out.info("The secret below is shown only this once. Store it now: it cannot be shown again.");
      ctx.out.result(
        { ...token, secret, secretShownOnce: true, next: `Give it to the agent as ${envNames.token}, together with ${envNames.server}.` },
        [
          `Created token ${token.name} (${token.id}).`,
          `  scopes:   ${token.scopes.join(", ")}`,
          `  projects: ${token.projectIds ? token.projectIds.join(", ") : "every project you can reach"}`,
          `  expires:  ${token.expiresAt ?? "never"}`,
          "",
          "Secret (shown once, store it now):",
          `  ${secret}`,
          "",
          `Give it to the agent as ${envNames.token}, together with ${envNames.server}. Revoke it with \`${nd} tokens revoke ${token.id}\`.`,
        ].join("\n"),
      );
    });
  ctx.supportsDryRun(create);
  helpAfter(
    create,
    [`${nd} tokens create --name ci --scope deploy --scope logs:read --expires 30d`, `${nd} tokens create --name agent --for-project my-site --json`],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.validation],
    `${sessionOnly}\nThe secret is in the output once (in --json, the \`secret\` field of the one document). Nothing else ever prints it.`,
  );

  const list = addPageFlags(
    tokens.command("list").description("List your tokens, without their secrets")
      .option("--everyone", "owner only, from a browser session (not a token): every token in the organisation, with whose it is (--all means every page, not every person)"),
  ).action(async (opts: PageFlags & { everyone?: boolean }) => {
    const client = ctx.client();
    const page = await loadPages(opts, (query) => client.tokensList({ query: { ...query, ...(opts.everyone && { everyone: true }) }, signal: ctx.signal }));
    showPage(ctx, page, opts.everyone ? [columns[0]!, { header: "OWNER", value: (t: TokenListItem) => t.owner.email }, ...columns.slice(1)] : columns, {
      empty: `You have no tokens. Create one: ${nd} tokens create --name <name>`,
      command: `tokens list${opts.everyone ? " --everyone" : ""}`,
    });
  });
  helpAfter(list, [`${nd} tokens list`, `${nd} tokens list --all --json`, `${nd} tokens list --everyone`], [exitCodes.forbidden], sessionOnly);

  const revoke = tokens
    .command("revoke")
    .description("Revoke a token: it stops working at once. Safe to repeat")
    .argument("<token-id>", `the token's id (starts with ${idPrefixes.token}_); \`${nd} tokens list\` shows them`)
    .action(async (id: string) => {
      if (!isId(id, idPrefixes.token)) throw usageError(`"${id}" is not a token id.`, `A token id starts with ${idPrefixes.token}_. \`${nd} tokens list\` shows them.`);
      const res = await ctx.client().tokensRevoke({ params: { token: id }, dryRun: ctx.dryRun, signal: ctx.signal });
      if ("dryRun" in res) return ctx.out.plan(res);
      ctx.out.result(res, `Revoked token ${res.name} (${res.id}) at ${res.revokedAt ?? "now"}. It no longer works.`);
    });
  ctx.supportsDryRun(revoke);
  helpAfter(revoke, [`${nd} tokens revoke ${idPrefixes.token}_0123456789abcdefghjkmnpqrs --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound], sessionOnly);
}
