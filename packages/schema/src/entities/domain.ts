import { z } from "zod";
import { idPrefixes } from "../ids.ts";
import { openEnum } from "../open-enum.ts";
import { idSchema, timestamp } from "./common.ts";

export const domainStatuses = ["pending", "verified"] as const;

/** Names the platform serves itself and so never hands to an app (a name under one would shadow another app's automatic address). */
export const reservedDomainSuffixes = [".sslip.io", ".nip.io"] as const;

const label = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Why a name cannot be a custom domain, or null when it can. Checks the name alone; the server also refuses its own host and,
 * in domain mode, names under the server's domain. Only ASCII is accepted: write an international name as punycode (`xn--...`).
 */
export function domainProblem(name: string): string | null {
  if (name.includes("*")) return "A wildcard is not a domain name here: add the exact name.";
  if (name.length > 253) return "A domain name is at most 253 characters.";
  const labels = name.split(".");
  if (labels.length < 2) return "Give a full name such as shop.example.com.";
  if (!labels.every((l) => label.test(l))) return "Use lowercase letters, digits and dashes, in parts of 1 to 63 characters that do not start or end with a dash. For an international name, use its punycode form (xn--...).";
  if (/^\d+$/.test(labels[labels.length - 1]!)) return "An IP address is not a domain name.";
  if (reservedDomainSuffixes.some((s) => name.endsWith(s))) return `Names under ${reservedDomainSuffixes.join(" and ")} are the platform's automatic addresses.`;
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

export const dnsRecordSchema = z.object({
  type: z.enum(["A", "CNAME"]),
  name: z.string().describe("The name the record is created for."),
  value: z.string().describe("What the record points to."),
}).meta({ id: "DnsRecord" });
export type DnsRecord = z.infer<typeof dnsRecordSchema>;

export const domainSchema = z.object({
  id: idSchema(idPrefixes.domain),
  appId: idSchema(idPrefixes.app),
  hostname: z.string(),
  status: openEnum(domainStatuses).describe("`pending` until the name has been checked to point at this server; then `verified`, and it serves the app's live version."),
  record: dnsRecordSchema.describe("The DNS record to create at your DNS provider: an A record to the server's IPv4 address."),
  alternative: dnsRecordSchema.nullable().describe("Where the name is a subdomain and the server has a domain: a CNAME to the app's automatic address, which also works and follows the server if its address changes. Null otherwise."),
  url: z.string().describe("Where the app answers once verified: https when the server is in domain mode (a certificate is requested on its own), plain http when it is not."),
  verifiedAt: timestamp.nullable(),
  createdAt: timestamp,
}).meta({ id: "Domain" });
export type Domain = z.infer<typeof domainSchema>;

export const domainListSchema = z.object({ items: z.array(domainSchema) }).meta({ id: "DomainList" });

export const domainCertificates = ["none", "pending", "managed"] as const;

/** A domain in the account-wide list: where it belongs (project, app, environment) and its state, without the DNS record (the app's Domains page has that). */
export const accountDomainSchema = z.object({
  id: idSchema(idPrefixes.domain),
  hostname: z.string(),
  project: z.object({ id: idSchema(idPrefixes.project), slug: z.string(), name: z.string() }),
  app: z.object({ id: idSchema(idPrefixes.app), slug: z.string(), name: z.string() }),
  environment: z.literal("production").describe("A custom domain always serves the app's production environment."),
  status: openEnum(domainStatuses).describe("The DNS state: `pending` until the name points at this server, then `verified`."),
  certificate: z.enum(domainCertificates).describe("`pending` until the domain is verified; `managed` once it is, when the server gets certificates on its own (a domain, or an IP address with TLS); `none` when the server serves plain http."),
  url: z.string(),
  verifiedAt: timestamp.nullable(),
  createdAt: timestamp,
}).meta({ id: "AccountDomain" });
export type AccountDomain = z.infer<typeof accountDomainSchema>;

export const accountDomainListSchema = z.object({ items: z.array(accountDomainSchema) }).meta({ id: "AccountDomainList" });

export const addDomainInputSchema = z.object({
  hostname: hostnameSchema.describe("The name to serve the app on, for example shop.example.com. Lowercase ASCII; no wildcard, no IP address."),
}).meta({ id: "AddDomainInput" });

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
