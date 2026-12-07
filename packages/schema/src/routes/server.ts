import { doctorReportSchema } from "../entities/doctor.ts";
import { serverUpdateSchema, startUpdateInputSchema, updateSettingsInputSchema } from "../entities/update.ts";
import { access, defineRoute } from "./define.ts";

// The server as a whole (F26). The owner's.
export const doctor = defineRoute({
  operationId: "serverDoctor",
  method: "GET",
  path: "/v1/server/doctor",
  summary: "Check the server's health: disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, services and object storage. Each check is ok, warn or fail, with a message and what to do. Answers 200 whatever it finds; read `ok`. Owner only.",
  access: access.scope("deploy"),
  response: doctorReportSchema,
});

// The server's own updates. The owner's: an update replaces the whole server.
const update = "/v1/server/update";
export const updateGet = defineRoute({
  operationId: "serverUpdateGet", method: "GET", path: update, access: access.scope("deploy"), response: serverUpdateSchema,
  summary: "The server's version, the releases newer than it (with their notes, and which have breaking changes), the two update switches, whether an update can be started from here, and how the last update went. Owner only.",
});
export const updateCheck = defineRoute({
  operationId: "serverUpdateCheck", method: "POST", path: `${update}/check`, access: access.scope("deploy"), response: serverUpdateSchema,
  summary: "Ask GitHub for the releases now, instead of waiting for the 6-hourly check. A check that fails is reported in `checkError` and keeps the releases of the last one that worked. With `updateAutomatically` on, a newer release without breaking changes is started by this check. Owner only.",
});
export const updateSettings = defineRoute({
  operationId: "serverUpdateSettings", method: "PATCH", path: update, access: access.scope("deploy"), body: updateSettingsInputSchema, response: serverUpdateSchema,
  summary: "Turn the 6-hourly check (`checkAutomatically`, default on) and automatic updates (`updateAutomatically`, default off) on or off. A release with breaking changes is never installed automatically. Owner only.",
});
export const updateStart = defineRoute({
  operationId: "serverUpdateStart", method: "POST", path: `${update}/start`, access: access.scope("deploy"), body: startUpdateInputSchema, successStatus: 202, response: serverUpdateSchema, errors: ["conflict"],
  summary: "Start the update to the newest release, or to `version` from the releases on offer. The updater on the server does it and the server restarts: poll `serverUpdateGet` (requests fail for a moment) until `update.state` is `succeeded` or `failed`. Refused with `conflict` when an update is already requested or running, when the version is not on offer, when the update has breaking changes and `acceptBreaking` is not true (`detail.versions` names them), and when the host has no updater (the hint has the command to run on the server). Owner only.",
});
