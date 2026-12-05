import { z } from "zod";
import { accountDomainListSchema, addDomainInputSchema, domainAddedSchema, domainChangedSchema, domainListSchema, domainRemovedSchema, domainVerifiedSchema, updateDomainInputSchema } from "../entities/domain.ts";
import { access, defineRoute, queryBoolean } from "./define.ts";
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
  summary: "Add a custom domain to an app's production environment. It starts `pending`: the answer holds the DNS record to create. A name belongs to one app. When the name's zone is managed in Basecamp the DNS record is created at the provider too (`dnsRecord`; the answer's `dnsRecords` says what happened, and a provider failure is a warning, not a failure of the add). With `redirectTo` it redirects to another domain of the app instead of serving it; with `pair` the apex and its www are added together, one redirecting to the other. Needs a project admin and the `domains` scope.",
  access: access.scope("domains"),
  params: appParams,
  body: addDomainInputSchema,
  successStatus: 201,
  response: domainAddedSchema,
  errors: ["conflict"],
});

export const update = defineRoute({
  operationId: "domainsUpdate",
  method: "PATCH",
  path: `${base}/{domain}`,
  summary: "Change what a domain does: serve the app, or redirect to another domain of the same app (301, 302, 307 or 308, 308 by default; the path and query are kept). The target must serve the app and not redirect itself, and a domain others redirect to cannot become a redirect. Needs a project admin and the `domains` scope.",
  access: access.scope("domains"),
  params: domainParams,
  body: updateDomainInputSchema,
  response: domainChangedSchema,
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
  summary: "Remove a custom domain: it stops answering at once. The app's automatic address is not affected. A domain that other domains redirect to is refused, naming them. The DNS records Basecamp made for it at the provider are deleted too (`dnsRecords=false` keeps them); one changed at the provider since is left, with a note.",
  access: access.scope("domains"),
  params: domainParams,
  query: z.object({ dnsRecords: queryBoolean("Also delete the DNS records Basecamp made for the domain (default true). Records it did not make are never deleted.").optional() }),
  response: domainRemovedSchema,
  errors: ["conflict"],
});
