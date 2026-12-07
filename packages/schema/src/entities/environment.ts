import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { idSchema, timestamp } from "./common.ts";

export const environmentKinds = ["production", "preview"] as const;
export const environmentKindSchema = z.enum(environmentKinds);
export type EnvironmentKind = z.infer<typeof environmentKindSchema>;

export const environmentSchema = z.object({
  id: idSchema(idPrefixes.environment),
  organisationId: idSchema(idPrefixes.organisation),
  appId: idSchema(idPrefixes.app),
  kind: environmentKindSchema,
  branch: z.string().min(1).nullable(), // null for an upload-only app
  createdAt: timestamp,
});
export type Environment = z.infer<typeof environmentSchema>;

/** The most previews an app may have at once: each is a running container, so the number is bounded. */
export const MAX_PREVIEWS_PER_APP = 20;

/** A branch name as given (free text: slashes, dots, unicode), without control characters. */
export const branchNameSchema = z.string().min(1).max(255).refine((s) => [...s].every((c) => c.charCodeAt(0) > 0x1f && c.charCodeAt(0) !== 0x7f), "A branch name has no control characters.");

/** An environment as the API lists it: production, or one preview per branch. */
export const environmentViewSchema = environmentSchema.extend({
  url: z.string().nullable().describe("Where it answers now; null while it has no live deployment."),
  liveDeploymentId: idSchema(idPrefixes.deployment).nullable(),
  updatedAt: timestamp.describe("When its newest deployment was created, else when the environment was. UTC with milliseconds, for example 2026-12-03T10:00:00.123Z."),
}).meta({ id: "EnvironmentView" });
export type EnvironmentView = z.infer<typeof environmentViewSchema>;

export const environmentListSchema = z.object({ items: z.array(environmentViewSchema) }).meta({ id: "EnvironmentList" });
