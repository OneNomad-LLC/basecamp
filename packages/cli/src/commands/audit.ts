import type { AuditEvent } from "@onenomad/schema/entities/audit-event";
import { idPrefixes, isId, type Id } from "@onenomad/schema/ids";
import type { Command } from "commander";
import { actorLabel } from "../deployment-view.ts";
import { parseDurationMs } from "../duration.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { addPageFlags, loadPages, showPage, type PageFlags } from "../listing.ts";
import type { Context } from "../main.ts";

/** `2d`, `12h` or `90m` ago, or a date such as 2026-12-01 or 2026-12-01T12:00:00Z (UTC). Returns an ISO timestamp. */
function when(flag: string, raw: string, now: Date): string {
  const ago = parseDurationMs(raw, "mhdw");
  const at = ago !== null ? new Date(now.getTime() - ago) : new Date(raw.trim());
  if (Number.isNaN(at.getTime())) throw usageError(`${flag} "${raw}" is not a date or a duration.`, "Use a duration such as 2d, 12h or 90m (that long ago), or a date such as 2026-12-01 (UTC).");
  return at.toISOString();
}

function idFlag<P extends typeof idPrefixes.user | typeof idPrefixes.token>(flag: string, raw: string, prefix: P): Id<P> {
  if (!isId(raw, prefix)) throw usageError(`${flag} must be an id starting with ${prefix}_, not "${raw}".`, `\`${nd} tokens list\` shows token ids.`);
  return raw;
}

const who = (e: AuditEvent) => (e.origin === "server" ? `server command (${actorLabel(e.actor)})` : actorLabel(e.actor));

interface Flags extends PageFlags {
  action?: string; actorType?: string; actorUser?: string; actorToken?: string; targetType?: string; targetId?: string; since?: string; until?: string;
}

export default function register(program: Command, ctx: Context): void {
  const audit = program
    .command("audit")
    .description("Show the audit log: who changed what, and when, newest first")
    .option("--action <action>", "one action such as deployment.create, or a prefix ending in a dot such as deployment.")
    .option("--actor-type <type>", "who acted: user, token or server")
    .option("--actor-user <id>", "only this person (usr_...), including through their tokens")
    .option("--actor-token <id>", "only this token (tok_...)")
    .option("--target-type <type>", "only events about this kind of thing, for example app")
    .option("--target-id <id>", "only events about this id")
    .option("--since <when>", "only events from then on: 2d, 12h, 90m (that long ago) or a date")
    .option("--until <when>", "only events before then, in the same forms");
  addPageFlags(audit).action(async (opts: Flags) => {
    const actorType = opts.actorType;
    if (actorType !== undefined && !["user", "token", "server"].includes(actorType)) {
      throw usageError(`--actor-type must be user, token or server, not "${actorType}".`, `For example \`${nd} audit --actor-type token\`.`);
    }
    const now = ctx.now();
    const filters = {
      ...(ctx.config.project && { project: ctx.config.project }),
      ...(actorType && { actorType: actorType as "user" | "token" | "server" }),
      ...(opts.actorUser !== undefined && { actorUser: idFlag("--actor-user", opts.actorUser, idPrefixes.user) }),
      ...(opts.actorToken !== undefined && { actorToken: idFlag("--actor-token", opts.actorToken, idPrefixes.token) }),
      ...(opts.action && { action: opts.action }),
      ...(opts.targetType && { targetType: opts.targetType }),
      ...(opts.targetId && { targetId: opts.targetId }),
      ...(opts.since && { since: when("--since", opts.since, now) }),
      ...(opts.until && { until: when("--until", opts.until, now) }),
    };
    const client = ctx.client();
    const page = await loadPages(opts, (query) => client.auditList({ query: { ...query, ...filters }, signal: ctx.signal }));
    showPage(
      ctx,
      page,
      [
        { header: "TIME", value: (e: AuditEvent) => e.createdAt },
        { header: "ACTOR", value: who },
        { header: "ACTION", value: (e: AuditEvent) => e.action },
        { header: "TARGET", value: (e: AuditEvent) => (e.target ? `${e.target.type} ${e.target.label ?? e.target.id}` : "-") },
        { header: "PROJECT", value: (e: AuditEvent) => (e.project ? (e.project.slug ?? e.project.id) : "-") },
      ],
      { empty: "No audit events match.", command: "audit" },
    );
  });
  helpAfter(
    audit,
    [`${nd} audit`, `${nd} audit --project my-site --action deployment. --since 7d`, `${nd} audit --actor-type token --all --json`],
    [exitCodes.usage, exitCodes.notFound, exitCodes.validation],
    "The owner sees every event, with the caller's address (in --json); a project admin sees the events of their projects. Anyone else is refused. A token needs the elevated scope audit:read, and sees no more than its person and its project list allow.\n--project (or CAMP_PROJECT) limits the log to one project. Events about no project (setup, tokens, GitHub) are the owner's alone.\nThe log cannot be changed: there is no command to edit or remove an event.\n--json prints the API's page: { \"items\": [...], \"nextCursor\": ... }.",
  );
}
