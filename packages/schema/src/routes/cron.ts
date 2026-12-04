import { z } from "zod";
import { cronJobChangedSchema, cronJobListSchema, cronRunSchema, cronSecretSchema, createCronJobInputSchema, updateCronJobInputSchema } from "../entities/cron.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted, pageOf, pageQueryShape } from "./define.ts";
import { appParams } from "./apps.ts";

export const cronJobParams = appParams.extend({ job: z.string().min(1).max(100).describe("The cron job's id, `crn_...`.") });

const base = "/v1/projects/{project}/apps/{app}/cron";

export const list = defineRoute({
  operationId: "cronList",
  method: "GET",
  path: base,
  summary: "List an app's cron jobs, each with its next run and its latest run. A viewer may read.",
  access: access.authenticated,
  params: appParams,
  response: cronJobListSchema,
});

export const create = defineRoute({
  operationId: "cronCreate",
  method: "POST",
  path: base,
  summary: "Create a cron job: on the schedule, the server calls the path on the app's live production version with GET and `Authorization: Bearer <CRON_SECRET>`. At most 20 per app. Needs the developer role. The app's first job makes its secret; it reaches the app with its next deploy.",
  access: access.scope("deploy"),
  params: appParams,
  body: createCronJobInputSchema,
  successStatus: 201,
  response: cronJobChangedSchema,
  errors: ["conflict"],
});

export const update = defineRoute({
  operationId: "cronUpdate",
  method: "PATCH",
  path: `${base}/{job}`,
  summary: "Change a cron job's schedule, time zone, path, timeout, or turn it on or off. Needs the developer role. Changing the schedule or turning it on works out the next run from now.",
  access: access.scope("deploy"),
  params: cronJobParams,
  body: updateCronJobInputSchema,
  response: cronJobChangedSchema,
});

export const remove = defineRoute({
  operationId: "cronDelete",
  method: "DELETE",
  path: `${base}/{job}`,
  summary: "Delete a cron job and its run history. A call already in progress is not stopped. Needs the developer role.",
  access: access.scope("deploy"),
  params: cronJobParams,
  response: deleted(idPrefixes.cronJob, "DeletedCronJob"),
});

export const run = defineRoute({
  operationId: "cronRun",
  method: "POST",
  path: `${base}/{job}/run`,
  summary: "Call the job now, once, whether or not it is enabled. Answers 202 with the run, which is `running` until the app answers: read it with cronRuns. If the previous run is still going, or the app has no live version, the run is recorded as `skipped` and says why. Needs the developer role.",
  access: access.scope("deploy"),
  params: cronJobParams,
  successStatus: 202,
  response: cronRunSchema,
});

export const runs = defineRoute({
  operationId: "cronRuns",
  method: "GET",
  path: `${base}/{job}/runs`,
  summary: "A job's runs, newest first, kept for 30 days. A viewer may read.",
  access: access.authenticated,
  params: cronJobParams,
  query: z.object(pageQueryShape),
  response: pageOf(cronRunSchema, "CronRunPage"),
});

export const secretGet = defineRoute({
  operationId: "cronSecretGet",
  method: "GET",
  path: `${base}/secret`,
  summary: "Show the app's cron secret (its `CRON_SECRET`). Needs a project admin, the owner, or a token with `secrets:read`. Not found until the app has had a cron job. Recorded in the audit log.",
  access: access.scope("secrets:read"),
  params: appParams,
  response: cronSecretSchema,
});

export const secretRotate = defineRoute({
  operationId: "cronSecretRotate",
  method: "POST",
  path: `${base}/secret/rotate`,
  summary: "Make a new cron secret. The running version keeps the old one, and the platform keeps sending that one, until the app is deployed again: the new value reaches `CRON_SECRET` with the next deploy. Needs a project admin, the owner, or a token with `secrets:read`.",
  access: access.scope("secrets:read"),
  params: appParams,
  response: cronSecretSchema,
});
