import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

// Rolling releases (task 10.5, Q-27). An app can send a production deploy out in stages: the new version gets a share of the visitors (each visitor stays on one
// version, by a cookie), the old version keeps the rest, and after each stage's wait the share grows until the new version has everyone. A rise of 5xx answers on
// the new version rolls the release back by itself. Off by default per app.

export const rolloutLimits = {
  maxStages: 10,
  maxWaitMinutes: 1440,
  /** The new version's 5xx share, over this with at least `minRequests` answered in the stage, rolls the release back. */
  maxErrorRate: 0.05,
  minRequests: 20,
} as const;

/** One stage: the share of visitors on the new version, and how long to wait there before the next. The release completes after the last stage's wait, so 100% is implied. */
export const rolloutStageSchema = z.object({
  percent: z.number().int().min(1).max(99).describe("The share of new visitors sent to the new version in this stage, 1 to 99."),
  waitMinutes: z.number().int().min(0).max(rolloutLimits.maxWaitMinutes).describe("How long to stay in this stage before the next one (with auto-advance on)."),
}).meta({ id: "RolloutStage" });
export type RolloutStage = z.infer<typeof rolloutStageSchema>;

const stagesSchema = z.array(rolloutStageSchema).min(1).max(rolloutLimits.maxStages)
  .refine((s) => s.every((x, i) => i === 0 || x.percent > s[i - 1]!.percent), { message: "Each stage must send more visitors to the new version than the one before." });

export const rolloutSettingsSchema = z.object({
  enabled: z.boolean().describe("Whether a production deploy of this app is released in stages."),
  autoAdvance: z.boolean().describe("On: each stage moves on by itself after its wait. Off: a release waits at its first stage until someone promotes it."),
  stages: stagesSchema,
}).meta({ id: "RolloutSettings" });
export type RolloutSettings = z.infer<typeof rolloutSettingsSchema>;
export const defaultRolloutStages: RolloutStage[] = [{ percent: 10, waitMinutes: 5 }, { percent: 50, waitMinutes: 5 }];

export const updateRolloutSettingsInputSchema = z.object({
  enabled: rolloutSettingsSchema.shape.enabled.optional(),
  autoAdvance: rolloutSettingsSchema.shape.autoAdvance.optional(),
  stages: stagesSchema.optional(),
}).strict().meta({ id: "UpdateRolloutSettingsInput" });
export type UpdateRolloutSettingsInput = z.infer<typeof updateRolloutSettingsInputSchema>;

export const rolloutStatuses = ["progressing", "held", "completed", "aborted", "rolled_back"] as const;
export const rolloutStatusSchema = z.enum(rolloutStatuses);
export type RolloutStatus = z.infer<typeof rolloutStatusSchema>;
export const isActiveRollout = (s: RolloutStatus): boolean => s === "progressing" || s === "held";

export const rolloutSchema = z.object({
  id: idSchema(idPrefixes.rollout),
  status: rolloutStatusSchema.describe("`progressing` and `held` are running (both versions serve); `completed` (everyone is on the new version), `aborted` (someone sent everyone back to the old one, or a newer deploy replaced it) and `rolled_back` (the 5xx rule did) are over."),
  deploymentId: idSchema(idPrefixes.deployment).describe("The new version."),
  previousDeploymentId: idSchema(idPrefixes.deployment).describe("The version it replaces, which keeps running and serves the rest while the release runs."),
  stages: z.array(rolloutStageSchema),
  autoAdvance: z.boolean(),
  stageIndex: z.number().int().describe("The current stage, counted from 0."),
  percent: z.number().int().describe("The share of new visitors on the new version now: the stage's, or 100 once completed (0 after an abort or rollback)."),
  stageStartedAt: timestamp,
  // When the stage moves on by itself; null when held, when auto-advance is off, or when the release is over.
  nextAdvanceAt: timestamp.nullable(),
  requests: z.number().int().describe("Requests the new version answered in this stage."),
  errors: z.number().int().describe("How many of them were 5xx."),
  errorRate: z.number().nullable().describe("`errors / requests`, or null until the stage has at least 20 requests."),
  reason: z.string().nullable().describe("Why a release is over (the 5xx rule's numbers, a newer deploy), or the note of the last hold."),
  createdAt: timestamp,
  finishedAt: timestamp.nullable(),
}).meta({ id: "Rollout" });
export type Rollout = z.infer<typeof rolloutSchema>;

export const rolloutListSchema = z.object({ items: z.array(rolloutSchema) }).meta({ id: "RolloutList" });

/** `complete: true` sends everyone to the new version now; otherwise the release moves to its next stage. */
export const promoteRolloutInputSchema = z.object({ complete: z.boolean().optional().describe("Skip the stages left and send everyone to the new version.") }).strict().meta({ id: "PromoteRolloutInput" });
