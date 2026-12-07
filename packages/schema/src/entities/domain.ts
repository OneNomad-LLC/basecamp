import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";
import { dnsProviders } from "./dns.ts";
import { branchNameSchema } from "./environment.ts";

export const domainStatuses = ["pending", "verified"] as const;

/** Names the platform serves itself and so never hands to an app (a name under one would shadow another app's automatic address). */
export const reservedDomainSuffixes = [".sslip.io", ".nip.io"] as const;

const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A wildcard domain: `*.example.com`, every name one label below `example.com` (not `example.com` itself, and not `a.b.example.com`). */
export const isWildcard = (name: string): boolean => name.startsWith("*.");

/** The wildcard a concrete name falls under (`shop.example.com` is under `*.example.com`), or null for a name with no parent to speak of. */
export const wildcardOf = (name: string): string | null => {
  const dot = name.indexOf(".");
  return dot > 0 && name.indexOf(".", dot + 1) > 0 && !name.startsWith("*") ? `*${name.slice(dot)}` : null;
};

/** What a wildcard needs at the DNS provider, in words: the record shown for it is this one. */
export const wildcardNote = (name: string): string => `${name} needs a wildcard DNS record: an A record named ${name} (just \`*\` on some DNS providers) pointing at this server. Every name one label below ${name.slice(2)} then serves the app, with a certificate requested on its first visit, unless a domain of its own claims that name.`;

/**
 * Why a name cannot be a custom domain, or null when it can. Checks the name alone; the server also refuses its own host and,
 * in domain mode, names under the server's domain. Only ASCII is accepted: write an international name as punycode (`xn--...`).
 * A wildcard (`*.example.com`) is a name too: what is under the `*` must be a full name.
 */
export function domainProblem(name: string): string | null {
  const base = isWildcard(name) ? name.slice(2) : name;
  if (base.includes("*")) return "A wildcard is written *.example.com: a * as the whole first part, and nowhere else.";
  if (name.length > 253) return "A domain name is at most 253 characters.";
  const labels = base.split(".");
  if (labels.length < 2) return base === name ? "Give a full name such as shop.example.com." : "Give a wildcard such as *.example.com: the name under the * needs two parts.";
  if (!labels.every((l) => label.test(l))) return "Use lowercase letters, digits and dashes, in parts of 1 to 63 characters that do not start or end with a dash. For an international name, use its punycode form (xn--...).";
  if (/^\d+$/.test(labels[labels.length - 1]!)) return "An IP address is not a domain name.";
  if (reservedDomainSuffixes.some((s) => `.${base}`.endsWith(s))) return `Names under ${reservedDomainSuffixes.join(" and ")} are the platform's automatic addresses.`;
  return null;
}

/** A hostname as typed: trimmed and lowercased, without a trailing dot, then checked by `domainProblem`. */
export const hostnameSchema = z
  .string()
  .max(300)
  .transform((s) => s.trim().toLowerCase().replace(/\.$/, ""))
  .superRefine((s, ctx) => {
    const problem = domainProblem(s);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

/** The statuses a redirect can answer with: the permanent and temporary pairs, each with and without keeping the request's method. */
export const redirectStatuses = [301, 302, 307, 308] as const;
export const defaultRedirectStatus = 308;
const redirectStatusSchema = z.literal([...redirectStatuses]);

/** Where a domain that does not serve the app sends its visitors: another domain of the same app, with the path and query kept. */
export const domainRedirectSchema = z.object({
  to: z.string().describe("The domain visitors are sent to: another domain of this app that serves it."),
  status: redirectStatusSchema.describe("The HTTP status of the redirect: 301 or 308 are permanent, 302 or 307 temporary; 307 and 308 keep the request's method."),
}).meta({ id: "DomainRedirect" });
export type DomainRedirect = z.infer<typeof domainRedirectSchema>;

/** What an app's domains look like to the redirect rules: its name, where it redirects to (null: it serves the app) and the branch it is for (null: production). */
export interface DomainRedirectRow { hostname: string; redirectTo: string | null; branch: string | null }

const environmentName = (branch: string | null): string => (branch === null ? "production" : `the ${branch} preview`);

/** The domains that redirect to `hostname`. */
export const redirectsHere = (rows: readonly DomainRedirectRow[], hostname: string): string[] => rows.filter((r) => r.redirectTo === hostname).map((r) => r.hostname).sort();

/**
 * Why `self` cannot redirect to `to`, or null when it can. `rows` are all the domains of the one app; `branch` is the branch `self` is for (null: production).
 * A redirect points at a domain of the same app that serves it, so there are no chains and no loops, and at one of the same environment (a visitor is not sent from
 * one environment's address to another's); another app's domain and an unknown name get the same answer, which tells nothing about other apps.
 */
export function redirectProblem(rows: readonly DomainRedirectRow[], self: string, to: string, branch: string | null): string | null {
  if (to === self) return `${self} cannot redirect to itself.`;
  if (isWildcard(to)) return `${to} is a wildcard, and a visitor cannot be sent to a wildcard. Redirect to one exact domain.`;
  const target = rows.find((r) => r.hostname === to);
  if (!target) return `${to} is not a domain of this app. A domain redirects to another domain of the same app: add it first.`;
  if (target.redirectTo) return `${to} redirects to ${target.redirectTo} itself. Redirect to the domain that serves the app, so a visitor is sent once.`;
  if (target.branch !== branch) return `${to} is for ${environmentName(target.branch)} and ${self} for ${environmentName(branch)}. A redirect stays inside one environment: give both the same branch.`;
  const behind = redirectsHere(rows, self);
  if (behind.length) return `${behind.join(", ")} redirect${behind.length === 1 ? "s" : ""} to ${self}, so it must keep serving the app. Point ${behind.length === 1 ? "it" : "them"} elsewhere first.`;
  return null;
}

/** Why `self` cannot be moved to `branch` (null: production): the domains that redirect to it would be left in another environment. Null when it can. */
export function branchProblem(rows: readonly DomainRedirectRow[], self: string, branch: string | null): string | null {
  const apart = rows.filter((r) => r.redirectTo === self && r.branch !== branch).map((r) => r.hostname).sort();
  const s = apart.length === 1;
  return apart.length ? `${apart.join(", ")} redirect${s ? "s" : ""} to ${self}, and a redirect stays inside one environment. Move ${s ? "it" : "them"} to ${environmentName(branch)} first, or point ${s ? "it" : "them"} elsewhere.` : null;
}

export const domainPairs = ["apex-to-www", "www-to-apex", "both"] as const;

/**
 * The other half of a name's www pair: `example.com` and `www.example.com`. Null for any other name.
 * shortcut: an apex is a name of two labels, since there is no public-suffix list here, so shop.co.uk is not offered its www (www.shop.co.uk is offered its apex). Upgrade if that matters.
 */
export function wwwPair(hostname: string): { apex: string; www: string; added: "apex" | "www" } | null {
  const labels = hostname.split(".");
  if (labels[0] === "www" && labels.length > 2) return { apex: labels.slice(1).join("."), www: hostname, added: "www" };
  if (labels.length === 2) return { apex: hostname, www: `www.${hostname}`, added: "apex" };
  return null;
}

export const dnsRecordSchema = z.object({
  type: z.enum(["A", "CNAME"]),
  name: z.string().describe("The name the record is created for."),
  value: z.string().describe("What the record points to."),
}).meta({ id: "DnsRecord" });
export type DnsRecord = z.infer<typeof dnsRecordSchema>;

/** What the last DNS check of a domain found: the server makes one in the background (a minute apart at first, then less often) and whenever someone verifies by hand. */
export const domainLastCheckSchema = z.object({
  at: timestamp,
  passed: z.boolean().describe("Whether the name pointed at this server."),
  found: z.array(z.string()).describe("What DNS answered, for example `A 203.0.113.5`; empty when there was no answer."),
  message: z.string().describe("In words: what was found and, when it was wrong, the record to fix."),
}).meta({ id: "DomainLastCheck" });
export type DomainLastCheck = z.infer<typeof domainLastCheckSchema>;

const lastCheck = domainLastCheckSchema.nullable().describe("The last DNS check of this name, by the server or by hand. Null before the first.");
const misconfiguredSince = timestamp.nullable().describe("When it went wrong, UTC with milliseconds. Set when the domain is verified but its DNS no longer points at this server (\"Invalid configuration\"): it keeps serving from its route, and the owner is notified once. Null when it is right, and while it is pending.");

/** A DNS record of a domain, as DNS shows it: the whole name (`www.example.com`, `*.example.com`), not the zone-relative one. */
export const domainDnsRecordSchema = z.object({
  name: z.string().describe("The whole name the record is at, for example www.example.com."),
  type: z.string(),
  value: z.string(),
}).meta({ id: "DomainDnsRecord" });

/** Where a domain's DNS is managed: its zone is one of a DNS connection, so Basecamp can create its record (task 12.3). */
export const domainDnsSchema = z.object({
  zone: z.string().describe("The managed zone the name is in: the longest one that matches."),
  provider: openEnum(dnsProviders),
  connection: z.string().describe("The name of the DNS connection."),
  records: z.number().int().describe("How many records Basecamp made for this domain. Removing the domain offers to remove these, and never any other."),
}).meta({ id: "DomainDns" });
export type DomainDns = z.infer<typeof domainDnsSchema>;

const dns = domainDnsSchema.nullable().describe("Set when the name's zone is managed in Basecamp (a DNS connection holds it): the zone, the provider and how many records Basecamp made for the domain. Null otherwise.");

/** What adding a domain did, or would do, at the zone's provider. */
export const domainDnsOutcomeSchema = z.object({
  zone: z.string(),
  provider: openEnum(dnsProviders),
  created: z.array(domainDnsRecordSchema).describe("Records made at the provider and remembered for these domains."),
  kept: z.array(domainDnsRecordSchema).describe("Records the zone already had with the right value: left alone and not remembered, so removing the domain does not remove them."),
  replaced: z.array(domainDnsRecordSchema.extend({ was: z.array(z.string()).describe("What was at the name, for example `A 198.51.100.4`; deleted for it.") })).describe("Records that were there with another value and were replaced because `replaceDnsRecord` was set."),
  conflicts: z.array(domainDnsRecordSchema.extend({ found: z.array(z.string()).describe("What is at the name, for example `CNAME example.github.io`.") })).describe("Records not made because the name already has others; each is the record that was wanted. Set `replaceDnsRecord` to replace what is there."),
  warning: z.string().nullable().describe("Why records were not made, or not all of them: the provider refused, or only the account owner may change DNS. The domain is added all the same."),
}).meta({ id: "DomainDnsOutcome" });
export type DomainDnsOutcome = z.infer<typeof domainDnsOutcomeSchema>;

/** Where a name stands at the DNS providers connected here, before or after it is added. */
export const domainDnsCheckStates = ["missing", "right", "conflict", "unmanaged", "unreadable"] as const;
export const domainDnsCheckItemSchema = z.object({
  hostname: z.string(),
  state: openEnum(domainDnsCheckStates).describe("`missing`: the zone is managed here and has no record at the name, or only Porkbun's parking record (`found`, which is replaced without asking), so Basecamp can make it. `right`: the record is already there. `conflict`: the name has other records (`found`), which are only replaced when asked. `unmanaged`: no connected zone can change the name (`note` says why when a provider holds the zone but does not answer for it). `unreadable`: the provider could not be asked (`note`)."),
  zone: z.string().nullable().describe("The connected zone that holds the name, or null."),
  provider: openEnum(dnsProviders).nullable(),
  connection: z.string().nullable().describe("The name of the DNS connection that holds the zone."),
  record: domainDnsRecordSchema.describe("The record the name needs: an A record to this server's IPv4 address."),
  found: z.array(z.string()).describe("Other A, AAAA, CNAME or ALIAS records at the name now, for example `A 76.76.21.21` or a parked domain's `ALIAS uixie.porkbun.com`. Replacing deletes these."),
  note: z.string().nullable().describe("Why the name is unmanaged or unreadable; for a parked name, that Porkbun's parking record is replaced without asking. Null otherwise."),
}).meta({ id: "DomainDnsCheckItem" });
export type DomainDnsCheckItem = z.infer<typeof domainDnsCheckItemSchema>;
export const domainDnsCheckSchema = z.object({
  items: z.array(domainDnsCheckItemSchema).describe("One per name asked about: the name, then its apex or www half when `pair` is set."),
  checkedAt: timestamp.describe("When the zones were last read from the providers, UTC with milliseconds. The list is read again when a name is in none of them."),
}).meta({ id: "DomainDnsCheck" });
export type DomainDnsCheck = z.infer<typeof domainDnsCheckSchema>;

export const domainDnsRecordInputSchema = z.object({
  replace: z.boolean().optional().describe("Delete the other A, AAAA, CNAME or ALIAS records at the name (they are listed in the answer) and make the A record. A CNAME or ALIAS is deleted before the A record is made, since nothing may sit beside it, and is put back if the A record is refused. Without it, a name that has others is left alone and reported in `conflicts`."),
}).meta({ id: "DomainDnsRecordInput" });

/** What removing a domain did, or would do, to the records Basecamp made for it. */
export const domainDnsRemovalSchema = z.object({
  removed: z.array(domainDnsRecordSchema).describe("Records deleted at the provider."),
  left: z.array(domainDnsRecordSchema.extend({ why: z.string() })).describe("Records Basecamp made and left: changed at the provider since, or the provider could not be reached."),
}).meta({ id: "DomainDnsRemoval" });
export type DomainDnsRemoval = z.infer<typeof domainDnsRemovalSchema>;

export const domainSchema = z.object({
  id: idSchema(idPrefixes.domain),
  appId: idSchema(idPrefixes.app),
  hostname: z.string(),
  status: openEnum(domainStatuses).describe("`pending` until the name has been checked to point at this server (the server checks on its own, or verify it by hand); then `verified`, and it serves the app's live version."),
  record: dnsRecordSchema.describe("The DNS record to create at your DNS provider: an A record to the server's IPv4 address."),
  alternative: dnsRecordSchema.nullable().describe("Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise."),
  url: z.string().describe("Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not."),
  branch: z.string().nullable().describe("The git branch whose preview this domain serves (Vercel's Git branch setting): it routes to that branch's live deployment, follows each new deploy of the branch, and has no route while the branch has nothing live. Null: it serves production."),
  redirect: domainRedirectSchema.nullable().describe("Null when the domain serves the app; otherwise where every request to it is sent, by the proxy, without reaching the app."),
  check: lastCheck,
  misconfiguredSince,
  dns,
  verifiedAt: timestamp.nullable(),
  createdAt: timestamp,
}).meta({ id: "Domain" });
export type Domain = z.infer<typeof domainSchema>;

const branchWarning = z.string().nullable().describe("A note when the domain is set to a branch that is not in the app's GitHub repository and has no preview yet (the branch may be created later, so the domain is kept). Null when there is nothing to say, and when GitHub could not be asked.");

/** The answer to adding a domain: the domain, and with a www pair the other half of it. */
export const domainAddedSchema = domainSchema.extend({
  companion: domainSchema.nullable().describe("With `pair`: the other half of the www pair, added in the same call. Null otherwise."),
  warning: branchWarning,
  dnsRecords: domainDnsOutcomeSchema.nullable().describe("What happened at the DNS provider when the name's zone is managed here and records were asked for; null when it is not, or `dnsRecord` was false."),
}).meta({ id: "DomainAdded" });
export type DomainAdded = z.infer<typeof domainAddedSchema>;

/** The answer to changing a domain: the domain, and a note about its branch. */
export const domainChangedSchema = domainSchema.extend({ warning: branchWarning }).meta({ id: "DomainChanged" });
export type DomainChanged = z.infer<typeof domainChangedSchema>;

/** The answer to making an added domain's DNS record: what happened at the provider, and the domain after the check that follows. */
export const domainDnsRecordChangedSchema = z.object({
  domain: domainSchema.describe("The domain, checked once right after a record was made or found right."),
  dnsRecords: domainDnsOutcomeSchema,
}).meta({ id: "DomainDnsRecordChanged" });
export type DomainDnsRecordChanged = z.infer<typeof domainDnsRecordChangedSchema>;

export const domainListSchema = z.object({ items: z.array(domainSchema) }).meta({ id: "DomainList" });

export const domainCertificates = ["none", "pending", "managed"] as const;

/** A domain in the account-wide list: where it belongs (project, app, environment) and its state, without the DNS record (the app's Domains page has that). */
export const accountDomainSchema = z.object({
  id: idSchema(idPrefixes.domain),
  hostname: z.string(),
  project: z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() }),
  app: z.object({ id: idSchema(idPrefixes.app), slug: z.string(), name: z.string() }),
  environment: z.enum(["production", "preview"]).describe("`production`, or `preview` for a domain set to a git branch (see `branch`)."),
  branch: z.string().nullable().describe("The branch whose preview the domain serves; null for production."),
  status: openEnum(domainStatuses).describe("The DNS state: `pending` until the name points at this server, then `verified`."),
  redirect: domainRedirectSchema.nullable().describe("Null when the domain serves the app; otherwise where it sends visitors."),
  certificate: z.enum(domainCertificates).describe("`pending` until the domain is verified; `managed` once it is, when the server gets certificates on its own (a domain, or an IP address with TLS); `none` when the server serves plain http."),
  url: z.string(),
  check: lastCheck,
  misconfiguredSince,
  dns,
  verifiedAt: timestamp.nullable(),
  createdAt: timestamp,
}).meta({ id: "AccountDomain" });
export type AccountDomain = z.infer<typeof accountDomainSchema>;

export const accountDomainListSchema = z.object({ items: z.array(accountDomainSchema) }).meta({ id: "AccountDomainList" });

export const addDomainDnsFields = {
  dnsRecord: z.boolean().optional().describe("Create the DNS record at the provider when the name's zone is managed in Basecamp (a DNS connection holds it): A to this server for a name or an apex, `*` for a wildcard, both names for a www pair. Default true there, and nothing otherwise. A record the zone already has with the right value is kept; one with another value (or a CNAME at the name) is reported and left unless `replaceDnsRecord` is set. Only the account owner changes DNS."),
  replaceDnsRecord: z.boolean().optional().describe("Replace what the name already has at the provider (another A or AAAA, a CNAME) with the record this domain needs. Default false: those are reported in `dnsRecords.conflicts` and left."),
};

export const addDomainInputSchema = z.object({
  hostname: hostnameSchema.describe("The name to serve the app on, for example shop.example.com, or a wildcard such as *.example.com (every name one label below example.com: it needs a wildcard DNS record, each name gets a certificate on its first visit, and a domain added on its own wins over it). Lowercase ASCII; no IP address. A wildcard can redirect but cannot be redirected to, and has no www pair."),
  redirectTo: hostnameSchema.optional().describe("Redirect this name to another domain of the app instead of serving the app. That domain must already be added and serve the app (not itself redirect)."),
  redirectStatus: redirectStatusSchema.optional().describe(`The redirect's HTTP status (default ${defaultRedirectStatus}). Only with redirectTo, or a pair that redirects.`),
  branch: branchNameSchema.nullable().optional().describe("Serve this git branch's preview instead of production (null or omitted: production). Both halves of a pair get it. A redirect must be in the same environment as its target. For an app from GitHub, a branch the repository does not have (and with no preview yet) is added anyway: the answer's `warning` says so."),
  ...addDomainDnsFields,
  pair: z.enum(domainPairs).optional().describe("For an apex (example.com) or its www: add the other half too, in the same call. `apex-to-www` makes the apex redirect to www (Vercel's default), `www-to-apex` the reverse, `both` serves the app on both. Not with redirectTo."),
}).meta({ id: "AddDomainInput" });

export const updateDomainInputSchema = z.object({
  redirectTo: hostnameSchema.nullable().optional().describe("Redirect to this other domain of the app, or null to serve the app again. Omit to keep the current one."),
  redirectStatus: redirectStatusSchema.optional().describe("The redirect's HTTP status. Omit to keep it (a new redirect gets 308)."),
  branch: branchNameSchema.nullable().optional().describe("Serve this git branch's preview, or null for production. Omit to keep the current one. For an app from GitHub, a branch the repository does not have (and with no preview yet) is accepted: the answer's `warning` says so."),
}).meta({ id: "UpdateDomainInput" });

export const domainCheckSchema = z.object({
  passed: z.boolean(),
  expected: z.string().describe("What the check wanted to find, in words."),
  found: z.array(z.string()).describe("What DNS answered, for example `A 203.0.113.5`; empty when there was no answer."),
  message: z.string(),
}).meta({ id: "DomainCheck" });

export const domainVerifiedSchema = z.object({
  domain: domainSchema,
  check: domainCheckSchema,
}).meta({ id: "DomainVerification" });
export type DomainVerification = z.infer<typeof domainVerifiedSchema>;

/** The answer to removing a domain. */
export const domainRemovedSchema = z.object({
  id: idSchema(idPrefixes.domain),
  deleted: z.literal(true),
  dns: domainDnsRemovalSchema.nullable().describe("What happened to the records Basecamp made for the domain; null when it made none, or `dnsRecords` was false."),
}).meta({ id: "DeletedDomain" });
export type DomainRemoved = z.infer<typeof domainRemovedSchema>;
