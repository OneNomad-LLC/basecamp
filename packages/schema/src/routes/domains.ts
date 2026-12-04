import { z } from "zod";
import { accountDomainListSchema, addDomainInputSchema, domainListSchema, domainSchema, domainVerifiedSchema } from "../entities/domain.ts";
import { idPrefixes } from "../ids.ts";
import { access, defineRoute, deleted } from "./define.ts";
import { appParams } from "./apps.ts";

export const domainParams = appParams.extend({ domain: z.string().min(1).max(300).describe("The domain name, for example shop.example.com (its id also works).") });

const base = "/v1/projects/{project}/apps/{app}/domains";

export const list = defineRoute({
  operationId: "domainsList",
  method: "GET",
  path: base,
  summary: "List an app's custom domains, each with its status and the DNS record to create.",
  access: access.authenticated,
  params: appParams,
  response: domainListSchema,
});

export const listAll = defineRoute({
  operationId: "domainsListAll",
  method: "GET",
  path: "/v1/domains",
  summary: "List the custom domains of every project you can reach (or of one, with `project`), each with its project, app, environment, DNS status, certificate state and when it was added. To add, verify or remove one, use the app's domain routes.",
  access: access.authenticated,
  query: z.object({ project: z.string().min(1).max(100).optional().describe("Only this project's domains (slug or id).") }),
  response: accountDomainListSchema,
});

export const add = defineRoute({
  operationId: "domainsAdd",
  method: "POST",
  path: base,
  summary: "Add a custom domain to an app's production environment. It starts `pending`: the answer holds the DNS record to create. A name belongs to one app. Needs a project admin and the `domains` scope.",
  access: access.scope("domains"),
  params: appParams,
  body: addDomainInputSchema,
  successStatus: 201,
  response: domainSchema,
  errors: ["conflict"],
});

export const verify = defineRoute({
  operationId: "domainsVerify",
  method: "POST",
  path: `${base}/{domain}/verify`,
  summary: "Check from the server that the name points at it. On a pass the domain becomes `verified`, serves the app's live version and gets a certificate; on a miss it stays `pending` and the answer says what DNS returned and what was expected. Safe to repeat.",
  access: access.scope("domains"),
  params: domainParams,
  response: domainVerifiedSchema,
});

export const remove = defineRoute({
  operationId: "domainsRemove",
  method: "DELETE",
  path: `${base}/{domain}`,
  summary: "Remove a custom domain: it stops answering at once. The app's automatic address is not affected.",
  access: access.scope("domains"),
  params: domainParams,
  response: deleted(idPrefixes.domain, "DeletedDomain"),
});
