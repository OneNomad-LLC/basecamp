import { randomBytes } from "node:crypto";

// One prefix per SOW data-model entity that has an id. Values are the on-the-wire prefixes.
export const idPrefixes = {
  organisation: "org",
  server: "srv",
  user: "usr",
  project: "prj",
  app: "app",
  environment: "env",
  deployment: "dep",
  domain: "dom",
  gitConnection: "gcn",
  database: "dbs",
  service: "svc",
  bucket: "bkt",
  cronJob: "crn",
  cronRun: "crr",
  flag: "flg",
  token: "tok",
  invite: "inv",
  auditEvent: "aud",
  usageSample: "use",
  backup: "bak",
  notificationTarget: "ntf",
  notificationDelivery: "ntd",
  logDrain: "drn",
  firewallRule: "fwr",
  firewallBlock: "fwb",
  rollout: "rol",
  dnsConnection: "dns",
  domainDnsRecord: "ddr",
  // Internal records with no public entity schema.
  session: "ses",
  setupLink: "stp",
  job: "job",
  sourceUpload: "upl",
  envVar: "evr",
  sharedEnvVar: "sev",
  gitInstallation: "gin",
  event: "evt",
} as const;

export type IdPrefix = (typeof idPrefixes)[keyof typeof idPrefixes];
export type Id<P extends IdPrefix = IdPrefix> = `${P}_${string}`;

// Lowercase base32 without i, l, o, u. 32 symbols divide 256, so masking a random byte is unbiased.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
// 26 symbols is 130 bits of randomness: collisions are not a practical concern.
const BODY_LENGTH = 26;

export function newId<P extends IdPrefix>(prefix: P): Id<P> {
  let body = "";
  for (const b of randomBytes(BODY_LENGTH)) body += ALPHABET[b & 31];
  return `${prefix}_${body}`;
}

export function isId<P extends IdPrefix>(value: unknown, prefix: P): value is Id<P> {
  return (
    typeof value === "string" &&
    value.length === prefix.length + 1 + BODY_LENGTH &&
    value.startsWith(`${prefix}_`) &&
    [...value.slice(prefix.length + 1)].every((c) => ALPHABET.includes(c))
  );
}
