import { and, eq, ne } from "drizzle-orm";
import { isWildcard } from "@onenomad/schema/entities/domain";
import type { ProtectionMethod } from "@onenomad/schema/entities/protection";
import type { DbOrTx } from "../db/client.ts";
import { app, domain, environment, project, server } from "../db/schema.ts";
import { ServerAddressError, hostnameColumns, hostnameOf } from "../proxy/address.ts";
import { COOKIE_NAME, fingerprintOf, verifyToken, type CodeBook } from "../protection/sign.ts";
import { byHost } from "../domains/wildcard.ts";
import { registerGateCheck } from "./registry.ts";
import { PASS, type GateCheck, type GateInput, type GateResult } from "./types.ts";

// Deployment protection (task 10.2, Q-27): a project asks visitors to sign in as a member (or type a shared password) before its previews, or its previews and production,
// answer. This is the gate's check: it knows, in memory, which hosts are protected and how, and lets a request through only with the cookie the sign-in hop or the password page
// set (src/protection/pages.ts). The cookie is host-only and signed; it proves the project's protection as it was when the visitor got in, so changing the method or the
// password signs everyone out. A visitor with none is sent to sign in (GET and HEAD) or told to (any other method).

export interface HostPolicy {
  organisationId: string;
  projectId: string;
  projectSlug: string;
  appId: string;
  scope: "preview" | "production";
  method: ProtectionMethod;
  passwordHash: string | null;
}

/** What the check needs from the running server: the key tokens are signed with, the dashboard's address (where sign-in happens), the clock. Set when the server's pages are registered. */
export interface ProtectionContext { key: Buffer; dashboardUrl: string; clock: () => Date; codes: CodeBook }
let context: ProtectionContext | null = null;
export const setProtectionContext = (c: ProtectionContext | null): void => { context = c; };
export const protectionContext = (): ProtectionContext | null => context;

let hosts: ReadonlyMap<string, HostPolicy | null> = new Map();
/** The protection of a host (lower case, no port), or undefined when it has none. */
export const policyOf = (host: string): HostPolicy | undefined => byHost(hosts, host);

/**
 * Every protected host: for each project with protection on, the address of each of its preview environments, and (for `all`) of its production environments and its
 * verified custom domains (a domain set to a branch counts as a preview address). An environment whose address cannot be made (the server's address is a name) has none to protect.
 */
export async function loadHostPolicies(db: DbOrTx): Promise<Map<string, HostPolicy>> {
  const out = new Map<string, HostPolicy>();
  const cols = { appId: app.id, projectId: project.id, organisationId: project.organisationId, mode: project.protectionMode, method: project.protectionMethod, hash: project.protectionPasswordHash };
  const envs = await db.select({ ...hostnameColumns, ...cols }).from(environment)
    .innerJoin(app, eq(app.id, environment.appId)).innerJoin(project, eq(project.id, app.projectId)).innerJoin(server, eq(server.id, app.serverId))
    .where(ne(project.protectionMode, "off"));
  for (const r of envs) {
    if (r.kind !== "preview" && r.mode !== "all") continue;
    try {
      out.set(hostnameOf(r).toLowerCase(), { organisationId: r.organisationId, projectId: r.projectId, projectSlug: r.projectSlug, appId: r.appId, scope: r.kind === "preview" ? "preview" : "production", method: r.method, passwordHash: r.hash });
    } catch (e) {
      if (!(e instanceof ServerAddressError)) throw e;
    }
  }
  const domains = await db.select({ hostname: domain.hostname, branch: domain.branch, projectSlug: project.slug, ...cols }).from(domain)
    .innerJoin(app, eq(app.id, domain.appId)).innerJoin(project, eq(project.id, app.projectId))
    .where(and(ne(project.protectionMode, "off"), eq(domain.status, "verified")));
  for (const r of domains) {
    // A domain set to a branch is a preview address (protected in `previews` and `all`); one without is production's (`all` only).
    if (r.branch === null && r.mode !== "all") continue;
    out.set(r.hostname.toLowerCase(), { organisationId: r.organisationId, projectId: r.projectId, projectSlug: r.projectSlug, appId: r.appId, scope: r.branch === null ? "production" : "preview", method: r.method, passwordHash: r.hash });
  }
  return out;
}

const text = (status: number, body: string, headers: Record<string, string> = {}): GateResult => ({ pass: false, status, headers: { "content-type": "text/plain; charset=utf-8", ...headers }, body });

/** Where a visitor with no cookie goes: the dashboard's sign-in hop, or the password page on the app's own address. */
function challenge(input: GateInput, policy: HostPolicy, c: ProtectionContext): GateResult {
  if (input.method !== "GET" && input.method !== "HEAD") {
    return text(401, policy.method === "password" ? "This address is protected by a password. Open it in a browser and enter the password first.\n" : "This address is protected. Open it in a browser and sign in first.\n");
  }
  const to = encodeURIComponent(input.url);
  const location = policy.method === "password"
    ? `/_basecamp/protection/password?to=${to}`
    : `${c.dashboardUrl.replace(/\/$/, "")}/protection/hop?host=${encodeURIComponent(input.host)}&scheme=${input.scheme === "https" ? "https" : "http"}&to=${to}`;
  return { pass: false, status: 302, headers: { location, "content-type": "text/plain; charset=utf-8" }, body: "Redirecting to sign in.\n" };
}

export const protection: GateCheck = registerGateCheck({
  name: "protection",
  async load(db) {
    // Every verified exact domain without a policy is there as `null`, so that a wildcard (of another project's app, or of its own) never gives it one it does not have (see `byHost`).
    const policies = await loadHostPolicies(db);
    const next = new Map<string, HostPolicy | null>(policies);
    for (const r of await db.select({ hostname: domain.hostname }).from(domain).where(eq(domain.status, "verified"))) {
      const host = r.hostname.toLowerCase();
      if (!isWildcard(host) && !next.has(host)) next.set(host, null);
    }
    hosts = next;
    return new Set([...policies.values()].map((p) => p.appId));
  },
  applies: (host) => byHost(hosts, host) !== undefined,
  check(input) {
    const policy = byHost(hosts, input.host);
    if (!policy) return PASS;
    // Not ready (the server's pages are not up): a protected host is never left open.
    if (!context) return text(503, "Protection is starting. Try again in a moment.\n", { "retry-after": "5" });
    const cookie = input.cookies[COOKIE_NAME];
    const t = cookie ? verifyToken<{ h: string; p: string; f: string }>(context.key, cookie, context.clock().getTime(), "c") : null;
    if (t && t.h === input.host && t.p === policy.projectId && t.f === fingerprintOf(context.key, policy.method, policy.passwordHash)) return PASS;
    return challenge(input, policy, context);
  },
});
