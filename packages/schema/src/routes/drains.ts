import { z } from "zod";
import { createDrainInputSchema, drainCreatedSchema, drainListSchema, drainSchema, drainTestSchema, updateDrainInputSchema } from "../entities/drain.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";

export const drainParams = z.object({ drain: z.string().min(1).max(100).describe("The drain's id (`drn_...`) or name.") });

// Log drains belong to the account. The owner and the admins of projects manage them: the route table has no role for them (they are not about one
// project), the handler checks it. An admin who is not the owner sees and changes only drains set for projects they administer.
const who = "Needs the owner or a project admin; an admin works only with drains set for projects they administer.";

export const list = defineRoute({
  operationId: "drainsList", method: "GET", path: "/v1/drains", access: access.scope("deploy"), response: drainListSchema,
  summary: `List the account's log drains: where each sends, for which projects, sources and environments, and its delivery status (last success, last error, lines delivered and lines dropped). Keys are never shown. ${who}`,
});
export const create = defineRoute({
  operationId: "drainsCreate", method: "POST", path: "/v1/drains", access: access.scope("deploy"), body: createDrainInputSchema, successStatus: 201, response: drainCreatedSchema, errors: ["conflict"],
  summary: `Add a log drain: runtime and build logs and the request log of the chosen projects, sources and environments go to an HTTPS address (NDJSON or a JSON array, signed with an HMAC header), to Datadog, Axiom or Better Stack, or to a syslog server over TLS. Delivery is batched and retried, and never slows an app: when the receiver is down the oldest lines are dropped and counted. An HTTPS drain's signing secret is in the answer once. ${who} Only the owner may set a drain for every project.`,
});
export const update = defineRoute({
  operationId: "drainsUpdate", method: "PATCH", path: "/v1/drains/{drain}", access: access.scope("deploy"), params: drainParams, body: updateDrainInputSchema, response: drainSchema, errors: ["conflict"],
  summary: `Change a drain's name, destination, projects, sources or environments, or switch it off or on. Fields left out are kept; a new destination replaces the old one with its keys. ${who}`,
});
export const remove = defineRoute({
  operationId: "drainsDelete", method: "DELETE", path: "/v1/drains/{drain}", access: access.scope("deploy"), params: drainParams, response: deleted(idPrefixes.logDrain, "DeletedDrain"),
  summary: `Delete a drain; lines still waiting in its buffer are lost. ${who}`,
});
export const test = defineRoute({
  operationId: "drainsTest", method: "POST", path: "/v1/drains/{drain}/test", access: access.scope("deploy"), params: drainParams, response: drainTestSchema,
  summary: `Send one sample line to the drain now and say whether it arrived. ${who}`,
});
