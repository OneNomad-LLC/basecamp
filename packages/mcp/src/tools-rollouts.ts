import { rolloutStageSchema, type Rollout, type RolloutSettings } from "@onenomad/schema/entities/rollout";
import { idSchema } from "@onenomad/schema/entities/common";
import { idPrefixes } from "@onenomad/schema/ids";
import { z } from "zod";
import { project, app, tool, written, read, dry, plural, dropUndefined, type ToolDef } from "./kit.ts";

// Rolling releases: a production deploy goes out in stages, both versions serve while it runs, and a rise of 5xx rolls it back. Changing needs the `deploy` scope and the admin role.
const rollout = idSchema(idPrefixes.rollout).describe("The release id (`rol_...`), from list_rollouts.");
const who = "Needs the `deploy` scope and the admin role on the project.";

const settingsLine = (s: RolloutSettings): string => s.enabled
  ? `Rolling releases are on: ${s.stages.map((x) => `${x.percent}% for ${x.waitMinutes} min`).join(", ")}, then everyone. ${s.autoAdvance ? "Each stage moves on by itself." : "A release waits at its first stage until promoted."}`
  : "Rolling releases are off: a deploy switches all traffic at once.";
const line = (r: Rollout): string =>
  `${r.id} ${r.status.replace("_", " ")}: ${r.percent}% on ${r.deploymentId} (stage ${r.stageIndex + 1} of ${r.stages.length}; ${r.errors} of ${plural(r.requests, "request")} in this stage were 5xx${r.errorRate === null ? "" : `, ${(r.errorRate * 100).toFixed(1)}%`})${r.nextAdvanceAt ? `; next stage ${r.nextAdvanceAt}` : ""}${r.reason ? `. ${r.reason}` : ""}`;

const action = (name: string, title: string, op: "rolloutsHold" | "rolloutsResume" | "rolloutsAbort", description: string): ToolDef => tool({
  name, title, ops: [op], input: z.object({ project, app, rollout }), description: `${description} ${who} Call with \`dry_run: true\` first.`,
  run: async (a, { client, signal }) => written(await client[op]({ params: { project: a.project, app: a.app, rollout: a.rollout }, dryRun: dry(a), signal }), line),
});

export const rolloutTools: ToolDef[] = [
  tool({
    name: "list_rollouts", title: "List rolling releases", ops: ["rolloutsList"], input: z.object({ project, app }),
    description: "An app's rolling releases, newest first: status (`progressing`, `held`, `completed`, `aborted`, `rolled_back`), the share of visitors on the new version, the stage, the new version's 5xx count, when the next stage starts and why a release ended. Needs any role. Returns `{ items }`.",
    run: async (a, { client, signal }) => { const l = await client.rolloutsList({ params: { project: a.project, app: a.app }, signal }); return read(l, `${plural(l.items.length, "release")}${l.items.map((r) => `\n${line(r)}`).join("")}`); },
  }),
  tool({
    name: "get_rollout_settings", title: "Get an app's rolling release settings", ops: ["rolloutsSettingsGet"], input: z.object({ project, app }),
    description: "Whether the app's production deploys go out in stages, whether each stage advances by itself, and the stages. Needs any role.",
    run: async (a, { client, signal }) => { const s = await client.rolloutsSettingsGet({ params: { project: a.project, app: a.app }, signal }); return read(s, settingsLine(s)); },
  }),
  tool({
    name: "update_rollout_settings", title: "Change an app's rolling release settings", ops: ["rolloutsSettingsUpdate"], idempotent: true,
    input: z.object({
      project, app, enabled: z.boolean().optional().describe("true: release production deploys in stages. false: switch all traffic at once, as before."),
      auto_advance: z.boolean().optional().describe("true: each stage moves on by itself after its wait. false: a release waits at its first stage until promote_rollout."),
      stages: z.array(rolloutStageSchema).min(1).max(10).optional().describe("The stages, each `{ percent, waitMinutes }` with percent 1 to 99 and rising; the release completes after the last stage's wait, so 100% is implied."),
    }),
    description: `Change an app's rolling release settings; fields left out are kept. It applies to the next production deploy. While a release runs both versions serve and each visitor stays on one (a cookie); if the new version's 5xx rate is over 5% with at least 20 requests in a stage, the release rolls back by itself (this needs request metrics on). ${who} Call with \`dry_run: true\` first.`,
    run: async (a, { client, signal }) => written(await client.rolloutsSettingsUpdate({ params: { project: a.project, app: a.app }, body: dropUndefined({ enabled: a.enabled, autoAdvance: a.auto_advance, stages: a.stages }), dryRun: dry(a), signal }), settingsLine),
  }),
  action("hold_rollout", "Hold a rolling release", "rolloutsHold", "Hold a running release where it is: both versions keep their share and the stage stops advancing. The 5xx rollback rule still applies."),
  action("resume_rollout", "Resume a held rolling release", "rolloutsResume", "Resume a held release: the current stage's wait starts again."),
  tool({
    name: "promote_rollout", title: "Promote a rolling release", ops: ["rolloutsPromote"], input: z.object({ project, app, rollout, complete: z.boolean().optional().describe("true: skip the stages left, send everyone to the new version and stop the old one. Default: move to the next stage (the last one ends the release).") }),
    description: `Move a running release to its next stage, or with \`complete: true\` finish it now. ${who} Call with \`dry_run: true\` first.`,
    run: async (a, { client, signal }) => written(await client.rolloutsPromote({ params: { project: a.project, app: a.app, rollout: a.rollout }, body: a.complete ? { complete: true } : {}, dryRun: dry(a), signal }), line),
  }),
  action("abort_rollout", "Abort a rolling release", "rolloutsAbort", "Abort a running release: everyone goes back to the old version and the new one stops."),
];
