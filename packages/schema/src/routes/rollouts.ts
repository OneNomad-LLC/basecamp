import { idPrefixes } from "../ids.ts";
import { idSchema } from "../entities/common.ts";
import { promoteRolloutInputSchema, rolloutListSchema, rolloutSchema, rolloutSettingsSchema, updateRolloutSettingsInputSchema } from "../entities/rollout.ts";
import { access, defineRoute } from "./define.ts";
import { appParams } from "./apps.ts";

// Rolling releases (task 10.5). A viewer reads; a project admin changes (and, for a token, the `deploy` scope).
export const rolloutParams = appParams.extend({ rollout: idSchema(idPrefixes.rollout).describe("The release's id (`rol_...`), from rolloutsList.") });

const base = "/v1/projects/{project}/apps/{app}/rollouts";
const who = "Needs a project admin and, for a token, the `deploy` scope.";

export const list = defineRoute({
  operationId: "rolloutsList", method: "GET", path: base, access: access.authenticated, params: appParams, response: rolloutListSchema,
  summary: "An app's rolling releases, newest first (the last 20): each with its status, stages, the share of visitors on the new version now, when it moves on, and the new version's request and 5xx counts in the stage. A release that is `progressing` or `held` is the one running now.",
});
export const settingsGet = defineRoute({
  operationId: "rolloutsSettingsGet", method: "GET", path: `${base}/settings`, access: access.authenticated, params: appParams, response: rolloutSettingsSchema,
  summary: "The app's rolling release settings: whether a production deploy is released in stages, whether the stages advance by themselves, and the stages (the share of new visitors on the new version, and the wait before the next stage).",
});
export const settingsUpdate = defineRoute({
  operationId: "rolloutsSettingsUpdate", method: "PATCH", path: `${base}/settings`, access: access.scope("deploy"), params: appParams, body: updateRolloutSettingsInputSchema, response: rolloutSettingsSchema,
  summary: `Turn rolling releases on or off for an app, set whether stages advance by themselves, or replace the stages (up to 10, each sending more visitors to the new version than the one before; the release completes after the last stage's wait). It applies to the next production deploy; a release already running keeps the stages it started with. Off: a deploy switches all traffic at once, as before. ${who}`,
});
export const hold = defineRoute({
  operationId: "rolloutsHold", method: "POST", path: `${base}/{rollout}/hold`, access: access.scope("deploy"), params: rolloutParams, response: rolloutSchema, errors: ["conflict"],
  summary: `Stop a running release where it is: both versions keep their share and the stage no longer advances. The 5xx rule still applies. ${who}`,
});
export const resume = defineRoute({
  operationId: "rolloutsResume", method: "POST", path: `${base}/{rollout}/resume`, access: access.scope("deploy"), params: rolloutParams, response: rolloutSchema, errors: ["conflict"],
  summary: `Let a held release go on: the current stage's wait starts again. ${who}`,
});
export const promote = defineRoute({
  operationId: "rolloutsPromote", method: "POST", path: `${base}/{rollout}/promote`, access: access.scope("deploy"), params: rolloutParams, body: promoteRolloutInputSchema, response: rolloutSchema, errors: ["conflict"],
  summary: `Move a running or held release to its next stage now, or with \`complete\` send everyone to the new version: the old version then stops. ${who}`,
});
export const abort = defineRoute({
  operationId: "rolloutsAbort", method: "POST", path: `${base}/{rollout}/abort`, access: access.scope("deploy"), params: rolloutParams, response: rolloutSchema, errors: ["conflict"],
  summary: `Send everyone back to the old version now; the new version stops and is marked superseded. ${who}`,
});
