import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { environmentKinds } from "./environment.ts";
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

export const deploymentStepNames = ["build", "start_container", "health_check", "switch_traffic"] as const;
export const deploymentStepNameSchema = z.enum(deploymentStepNames);
export type DeploymentStepName = z.infer<typeof deploymentStepNameSchema>;

/** Strict, for requests and for code that switches on a step. Responses carry `openEnum(deploymentStepStatuses)`: a newer server may add one. */
export const deploymentStepStatuses = ["pending", "running", "succeeded", "failed", "skipped"] as const;
export type DeploymentStepStatus = (typeof deploymentStepStatuses)[number];

export const deploymentStepSchema = z.object({
  name: openEnum(deploymentStepNames),
  status: openEnum(deploymentStepStatuses),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
}).meta({ id: "DeploymentStep" });
export type DeploymentStep = z.infer<typeof deploymentStepSchema>;

// A stable name for why a deployment failed, for programs to branch on. The words in `reason` can change; these do not.
// The list lives here so the server's diagnosis and every client read the same one.
export const diagnosisKinds = [
  "cancelled",
  "server_restarted",
  "address_unavailable",
  "proxy_unavailable",
  "address_conflict",
  "route_not_serving",
  "certificate_not_issued",
  "source_unavailable",
  "source_too_large",
  "disk_full",
  "image_missing",
  "out_of_memory",
  "build_out_of_memory",
  "build_timeout",
  "no_build_method",
  "package_manager_unavailable",
  "lockfile_missing",
  "lockfile_out_of_step",
  "install_network",
  "install_package_missing",
  "build_script_missing",
  "start_command_missing",
  "compile_error",
  "dockerfile_step_failed",
  "port_in_use",
  "missing_env_var",
  "missing_module",
  "start_command_not_found",
  "exited_early",
  "wrong_port",
  "localhost_only",
  "health_path_not_found",
  "health_status_error",
  "health_timeout",
  "health_refused",
  "unrecognised",
] as const;
export const diagnosisKindSchema = z.enum(diagnosisKinds);
export type DiagnosisKind = z.infer<typeof diagnosisKindSchema>;

// What an agent needs to diagnose a failed deploy (F13). `kind`, `command` and `servingDeploymentId` default when
// absent, because failures stored before they existed (a server upgraded in place) lack them.
export const deploymentFailureSchema = z.object({
  step: openEnum(deploymentStepNames),
  kind: openEnum(diagnosisKinds).default("unrecognised"),
  reason: z.string(),
  lastLines: z.array(z.string()).describe("The last lines of the failing step's log. Log content: empty (and `logsHidden` true) unless the caller may read logs: a member of the project, or a token with `logs:read`."),
  nextAction: z.string(),
  /** One command that fixes it, when a single command would; null otherwise. */
  command: z.string().min(1).nullable().default(null),
  /** The deployment still serving traffic that this failure left untouched; null if none (or not recorded). */
  servingDeploymentId: idSchema(idPrefixes.deployment).nullable().default(null),
  /**
   * True when the caller may not read this deployment's logs (a token without `logs:read`), so `lastLines` is empty and `reason` has the quoted log line
   * left out. False means `lastLines` is the whole tail: an empty one then means there were no lines.
   */
  logsHidden: z.boolean().default(false),
}).meta({ id: "DeploymentFailure" });
export type DeploymentFailure = z.infer<typeof deploymentFailureSchema>;

/** What the server itself writes and stores: every enumerated field is one of the known values (clients must not assume that of what they read). */
export type StoredStep = Omit<DeploymentStep, "name" | "status"> & { name: DeploymentStepName; status: DeploymentStepStatus };
export type StoredFailure = Omit<DeploymentFailure, "step" | "kind" | "logsHidden"> & {
  step: DeploymentStepName;
  kind: DiagnosisKind;
  /** `reason` with every quoted log line left out, for a caller who may not read logs. Stored beside it; never sent as a field. */
  reasonWithoutLog?: string;
};

/** The commit a deployment was built from. Null on a deployment of an uploaded folder. */
export const deploymentCommitSchema = z.object({
  sha: z.string().describe("The full commit sha."),
  message: z.string().describe("The first line of the commit message, cut at 200 characters."),
  author: z.string().nullable().describe("The author's GitHub login, else the name on the commit."),
  repository: z.string().describe("`owner/name` at the time of the deploy."),
}).meta({ id: "DeploymentCommit" });
export type DeploymentCommit = z.infer<typeof deploymentCommitSchema>;

export const deploymentSchema = z.object({
  id: idSchema(idPrefixes.deployment),
  organisationId: idSchema(idPrefixes.organisation),
  appId: idSchema(idPrefixes.app),
  environmentId: idSchema(idPrefixes.environment),
  /** What kind of environment this deployed to, so a client need not look the id up. Only `production` exists in this version. */
  environmentKind: openEnum(environmentKinds),
  ref: z.string().min(1), // commit SHA or upload reference
  /** The commit this was built from, when the app's source is a GitHub repository; null for an upload. */
  commit: deploymentCommitSchema.nullable().default(null),
  image: z.string().nullable(), // set once the build produces one
  status: openEnum(deploymentStatuses),
  // Where the app answers: a full URL, set while this deployment is live and null otherwise. Fetch it as it is.
  url: z.url().nullable(),
  // The deployment whose image this one reuses, when it is a rollback; null for one that was built.
  rolledBackFrom: idSchema(idPrefixes.deployment).nullable(),
  steps: z.array(deploymentStepSchema),
  failure: deploymentFailureSchema.nullable(),
  /** Identifies the set of environment variables this deployment was built and started with, never a value. Compare it with the app's current set to tell "changed since this deploy". Null for a deployment from before variables were recorded (and when an older server did not send it). */
  envHash: z.string().nullable().default(null),
  createdBy: actorSchema,
  createdAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
}).meta({ id: "Deployment" });
export type Deployment = z.infer<typeof deploymentSchema>;

// What a rollback answers: the deployment now live, and a sentence for the one thing that surprises (the same pattern
// as an app update's `note`). Only a rollback answers with it; every other route returns a plain deployment.
export const rolledBackDeploymentSchema = deploymentSchema.extend({
  /** Set when the app's saved settings differ from the ones the rolled-back version runs with; null otherwise. */
  note: z.string().nullable(),
}).meta({ id: "RolledBackDeployment" });
export type RolledBackDeployment = z.infer<typeof rolledBackDeploymentSchema>;
