import { z } from "zod";
import { attachServiceInputSchema, createServiceInputSchema, publicAccessInputSchema, serviceAttachedSchema, serviceDetachedSchema, serviceDetailSchema, serviceListSchema, servicePublicAccessSchema, serviceSchema, updateServiceInputSchema } from "../entities/service.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { projectParams } from "./projects.ts";

export const serviceParams = projectParams.extend({ service: z.string().min(1).max(100).describe("The service's slug or id (`svc_...`).") });
export const attachmentParams = serviceParams.extend({ app: z.string().min(1).max(100).describe("The attached app's slug or id.") });

const base = "/v1/projects/{project}/services";

export const list = defineRoute({
  operationId: "servicesList",
  method: "GET",
  path: base,
  summary: "List a project's data services (Postgres), each with its status and the apps it is attached to. Never shows credentials. A viewer may read.",
  access: access.authenticated,
  params: projectParams,
  response: serviceListSchema,
});

export const create = defineRoute({
  operationId: "servicesCreate",
  method: "POST",
  path: base,
  summary: "Create a data service in a project: its own container and volume on a private network, with a generated password, not reachable from the internet. Answers 202 with the service `creating`; read it until it is `running`. Needs a project admin.",
  access: access.scope("deploy"),
  params: projectParams,
  body: createServiceInputSchema,
  successStatus: 202,
  response: serviceSchema,
  errors: ["conflict"],
});

export const get = defineRoute({
  operationId: "servicesGet",
  method: "GET",
  path: `${base}/{service}`,
  summary: "One service with its connection details. The connection (password included) is returned only to the owner, a project admin, or a token with `secrets:read`; for anyone else it is null.",
  access: access.authenticated,
  params: serviceParams,
  response: serviceDetailSchema,
});

export const update = defineRoute({
  operationId: "servicesUpdate",
  method: "PATCH",
  path: `${base}/{service}`,
  summary: "Change a service's memory limit. The container is recreated on its volume, so the service restarts and connections drop for a few seconds. Answers 202 with the service `creating`. Needs a project admin.",
  access: access.scope("deploy"),
  params: serviceParams,
  body: updateServiceInputSchema,
  successStatus: 202,
  response: serviceSchema,
  errors: ["conflict"],
});

export const remove = defineRoute({
  operationId: "servicesDelete",
  method: "DELETE",
  path: `${base}/{service}`,
  summary: "Delete a service: it is detached from every app, and its container, volume (all the data) and network are removed. Cannot be undone; a dry run names what is lost. Needs a project admin and the `delete` scope.",
  access: access.scope("delete"),
  params: serviceParams,
  response: deleted(idPrefixes.service, "DeletedService"),
});

export const attach = defineRoute({
  operationId: "servicesAttach",
  method: "POST",
  path: `${base}/{service}/attachments`,
  summary: "Attach a service to an app in the same project: the connection string is injected as a secret variable (`DATABASE_URL` by default) into the app's production and preview deployments, from the next deploy. A preview shares the production database. Needs the developer role; anyone but the owner connects only one already connected to a project they belong to (a new one's first connection is the owner's).",
  access: access.scope("deploy"),
  params: serviceParams,
  body: attachServiceInputSchema,
  successStatus: 201,
  response: serviceAttachedSchema,
  errors: ["conflict"],
});

export const detach = defineRoute({
  operationId: "servicesDetach",
  method: "DELETE",
  path: `${base}/{service}/attachments/{app}`,
  summary: "Detach a service from an app. The variable goes from the next deploy; the data stays in the service. Needs the developer role.",
  access: access.scope("deploy"),
  params: attachmentParams,
  response: serviceDetachedSchema,
});

export const restart = defineRoute({
  operationId: "servicesRestart",
  method: "POST",
  path: `${base}/{service}/restart`,
  summary: "Restart a service: its container is recreated on the same volume. Connections drop for a few seconds. Answers 202 with the service `creating`. Needs a project admin.",
  access: access.scope("deploy"),
  params: serviceParams,
  successStatus: 202,
  response: serviceSchema,
  errors: ["conflict"],
});

export const publicAccess = defineRoute({
  operationId: "servicesPublicAccess",
  method: "POST",
  path: `${base}/{service}/public-access`,
  summary: "Turn public access on or off. On: the database's port is published on the server at a random high port and only TLS connections from outside are accepted (the connection string says `sslmode=require`; the certificate is self-signed). Off by default; turning it off unpublishes the port. The container is recreated, so it restarts. Owner only, with the `secrets:read` scope for a token.",
  access: access.scope("secrets:read"),
  params: serviceParams,
  body: publicAccessInputSchema,
  successStatus: 202,
  response: servicePublicAccessSchema,
  errors: ["conflict"],
});
