import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { actorSchema } from "./actor.ts";
import { idSchema, timestamp } from "./common.ts";

export const deploymentStatuses = [
  "queued",
  "building",
  "starting",
  "checking",
  "live",
  "failed",
  "superseded",
  "cancelled",
] as const;
export const deploymentStatusSchema = z.enum(deploymentStatuses);
export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;

export const deploymentStepNames = ["build", "start container", "health check", "switch traffic"] as const;
export const deploymentStepNameSchema = z.enum(deploymentStepNames);
export type DeploymentStepName = z.infer<typeof deploymentStepNameSchema>;

export const deploymentStepSchema = z.object({
  name: deploymentStepNameSchema,
  status: z.enum(["pending", "running", "succeeded", "failed", "skipped"]),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});
export type DeploymentStep = z.infer<typeof deploymentStepSchema>;

// What an agent needs to diagnose a failed deploy (F13).
export const deploymentFailureSchema = z.object({
  step: deploymentStepNameSchema,
  reason: z.string(),
  lastLines: z.array(z.string()),
  nextAction: z.string(),
});
export type DeploymentFailure = z.infer<typeof deploymentFailureSchema>;

export const deploymentSchema = z.object({
  id: idSchema(idPrefixes.deployment),
  organisationId: idSchema(idPrefixes.organisation),
  appId: idSchema(idPrefixes.app),
  environmentId: idSchema(idPrefixes.environment),
  ref: z.string().min(1), // commit SHA or upload reference
  image: z.string().nullable(), // set once the build produces one
  status: deploymentStatusSchema,
  steps: z.array(deploymentStepSchema),
  failure: deploymentFailureSchema.nullable(),
  createdBy: actorSchema,
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
});
export type Deployment = z.infer<typeof deploymentSchema>;
