import { beforeAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { Route, RouteBody, RouteParams, RouteQuery } from "@onenomad/schema/routes/define";
import { routeList, routes } from "@onenomad/schema/routes/registry";
import type { Target } from "../src/auth/authorize.ts";
import { createInvite } from "../src/auth/invites.ts";
import { projectMember } from "../src/db/schema.ts";
import { RolloutManager } from "../src/rollout/manager.ts";
import { seedUser } from "./db.ts";
import { seedDeployable, seedDeployment, type Deployable } from "./deploy-seed.ts";
import { withTestApp, type SignedIn } from "./app.ts";

// A9. Every route that is not public and has path parameters is authorised by its handler, once it has found the row
// (the shell cannot know the row's project before then). A handler that forgets is caught by the shell only after it
// returns, which is too late for a change it already committed. So this walks every such route:
//   1. as the owner, with `?dryRun=true` on changing routes: the handler must have called `authorize` for this route,
//      with the row's own organisation and project;
//   2. as a person with no access to the project, for real: refused, and nothing in the database changed.
// A new route with path parameters fails here until it has an entry in `requests`.

const authorizeCalls = vi.hoisted(() => [] as Array<{ operationId: string; target: Target }>);
vi.mock("../src/auth/authorize.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/auth/authorize.ts")>();
  return {
    ...real,
    authorize: (...args: Parameters<typeof real.authorize>) => {
      authorizeCalls.push({ operationId: args[2].operationId, target: args[3] });
      return real.authorize(...args);
    },
  };
});

const t = withTestApp();

interface Seeded { owner: SignedIn; stranger: SignedIn; s: Deployable; deploymentId: string; tokenId: string; memberId: string; inviteId: string }
type Req = { params: Record<string, string>; query?: Record<string, string | boolean>; body?: unknown };
const appParams = (x: Seeded) => ({ project: x.s.project.slug, app: x.s.app.slug });

// One entry per route with path parameters. Typed over the registry so a stale key does not compile.
const requests: Partial<Record<keyof typeof routes, (x: Seeded) => Req>> = {
  appsCreate: (x) => ({ params: { project: x.s.project.slug }, body: { name: "Second" } satisfies Partial<RouteBody<typeof routes.appsCreate>> }),
  appsList: (x) => ({ params: { project: x.s.project.slug } }),
  appsGet: (x) => ({ params: appParams(x) }),
  appsUpdate: (x) => ({ params: appParams(x), body: { name: "Renamed" } satisfies Partial<RouteBody<typeof routes.appsUpdate>> }),
  appsDelete: (x) => ({ params: appParams(x) }),
  deploymentsCreate: (x) => ({ params: appParams(x), body: { uploadId: "upl_aaaaaaaaaaaaaaaaaaaaaaaaaa" } satisfies RouteBody<typeof routes.deploymentsCreate> }),
  deploymentsList: (x) => ({ params: appParams(x) }),
  deploymentsGet: (x) => ({ params: { deployment: x.deploymentId } }),
  deploymentsCancel: (x) => ({ params: { deployment: x.deploymentId } }),
  deploymentsLogs: (x) => ({ params: { deployment: x.deploymentId } }),
  deploymentsLogsStream: (x) => ({ params: { deployment: x.deploymentId } }),
  appsLogs: (x) => ({ params: appParams(x) }),
  appsLogsStream: (x) => ({ params: appParams(x) }),
  projectsGet: (x) => ({ params: { project: x.s.project.slug } }),
  projectsUpdate: (x) => ({ params: { project: x.s.project.slug }, body: { name: "Renamed" } satisfies Partial<RouteBody<typeof routes.projectsUpdate>> }),
  projectsDelete: (x) => ({ params: { project: x.s.project.slug } }),
  appsRollback: (x) => ({ params: appParams(x), body: {} }),
  appsImport: (x) => ({ params: { project: x.s.project.slug }, body: { repository: "acme/web" } }),
  appsSync: (x) => ({ params: appParams(x), body: {} }),
  envList: (x) => ({ params: { ...appParams(x), kind: "production" } }),
  envSet: (x) => ({ params: { ...appParams(x), kind: "production" }, body: { key: "A", value: "1" } }),
  envSetMany: (x) => ({ params: { ...appParams(x), kind: "production" }, body: { variables: [{ key: "A", value: "1" }] } }),
  envSharedDelete: () => ({ params: { key: "A" } }),
  envDelete: (x) => ({ params: { ...appParams(x), kind: "production", key: "A" } }),
  domainsList: (x) => ({ params: appParams(x) }),
  domainsAdd: (x) => ({ params: appParams(x), body: { hostname: "shop.example.com" } }),
  domainsUpdate: (x) => ({ params: { ...appParams(x), domain: "shop.example.com" }, body: { redirectTo: null } }),
  domainsVerify: (x) => ({ params: { ...appParams(x), domain: "shop.example.com" } }),
  domainsRemove: (x) => ({ params: { ...appParams(x), domain: "shop.example.com" } }),
  domainsDnsCheck: (x) => ({ params: appParams(x), query: { hostname: "shop.example.com" } }),
  domainsDnsRecord: (x) => ({ params: { ...appParams(x), domain: "shop.example.com" }, body: {} }),
  environmentsList: (x) => ({ params: appParams(x) }),
  servicesList: (x) => ({ params: { project: x.s.project.slug } }),
  servicesCreate: (x) => ({ params: { project: x.s.project.slug }, body: { kind: "postgres", name: "main" } }),
  servicesGet: (x) => ({ params: { project: x.s.project.slug, service: "main" } }),
  servicesUpdate: (x) => ({ params: { project: x.s.project.slug, service: "main" }, body: { memoryMb: 512 } }),
  servicesDelete: (x) => ({ params: { project: x.s.project.slug, service: "main" } }),
  servicesAttach: (x) => ({ params: { project: x.s.project.slug, service: "main" }, body: { app: x.s.app.slug } }),
  servicesDetach: (x) => ({ params: { project: x.s.project.slug, service: "main", app: x.s.app.slug } }),
  servicesRestart: (x) => ({ params: { project: x.s.project.slug, service: "main" } }),
  servicesRestore: (x) => ({ params: { project: x.s.project.slug, service: "main" }, body: { backup: "bak_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  backupsGet: () => ({ params: { backup: "bak_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  backupsDelete: () => ({ params: { backup: "bak_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  servicesPublicAccess: (x) => ({ params: { project: x.s.project.slug, service: "main" }, body: { enabled: true } }),
  // account storage (8.3): no project in the path, so the authorisation is the organisation's, except connecting, which is the app's project's
  storageServicesGet: () => ({ params: { service: "main" } }),
  storageServicesUpdate: () => ({ params: { service: "main" }, body: { memoryMb: 512 } }),
  storageServicesDelete: () => ({ params: { service: "main" } }),
  storageServicesAttach: (x) => ({ params: { service: "main" }, body: { project: x.s.project.slug, app: x.s.app.slug } }),
  storageServicesDetach: (x) => ({ params: { service: "main", app: x.s.app.id } }),
  storageServicesRestart: () => ({ params: { service: "main" } }),
  storageServicesRestore: () => ({ params: { service: "main" }, body: { backup: "bak_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  storageServicesPublicAccess: () => ({ params: { service: "main" }, body: { enabled: true } }),
  storageBucketsGet: () => ({ params: { bucket: "uploads" } }),
  storageBucketsUpdate: () => ({ params: { bucket: "uploads" }, body: { public: true } }),
  storageBucketsDelete: () => ({ params: { bucket: "uploads" } }),
  storageBucketsAttach: (x) => ({ params: { bucket: "uploads" }, body: { project: x.s.project.slug, app: x.s.app.slug } }),
  storageBucketsDetach: (x) => ({ params: { bucket: "uploads", app: x.s.app.id } }),
  storageBucketsObjectsList: () => ({ params: { bucket: "uploads" } }),
  storageBucketsObjectsDownload: () => ({ params: { bucket: "uploads" }, query: { key: "a.txt" } }),
  storageBucketsObjectsUpload: () => ({ params: { bucket: "uploads" }, body: { key: "a.txt" } }),
  storageBucketsObjectsDelete: () => ({ params: { bucket: "uploads" }, body: { key: "a.txt" } }),
  bucketsList: (x) => ({ params: { project: x.s.project.slug } }),
  bucketsCreate: (x) => ({ params: { project: x.s.project.slug }, body: { name: "uploads" } }),
  bucketsGet: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" } }),
  bucketsUpdate: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" }, body: { public: true } }),
  bucketsDelete: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" } }),
  bucketsAttach: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" }, body: { app: x.s.app.slug } }),
  bucketsObjectsList: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" } }),
  bucketsObjectsDownload: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" }, query: { key: "a.txt" } }),
  bucketsObjectsUpload: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" }, body: { key: "a.txt" } }),
  bucketsObjectsDelete: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads" }, body: { key: "a.txt" } }),
  bucketsDetach: (x) => ({ params: { project: x.s.project.slug, bucket: "uploads", app: x.s.app.slug } }),
  environmentsRemove: (x) => ({ params: { ...appParams(x), environment: x.s.env.id } }),
  cronList: (x) => ({ params: appParams(x) }),
  cronCreate: (x) => ({ params: appParams(x), body: { schedule: "*/5 * * * *", path: "/api/cron" } }),
  cronUpdate: (x) => ({ params: { ...appParams(x), job: "crn_aaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: { enabled: false } }),
  cronDelete: (x) => ({ params: { ...appParams(x), job: "crn_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  cronRun: (x) => ({ params: { ...appParams(x), job: "crn_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  cronRuns: (x) => ({ params: { ...appParams(x), job: "crn_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  cronSecretGet: (x) => ({ params: appParams(x) }),
  cronSecretRotate: (x) => ({ params: appParams(x) }),
  flagsList: (x) => ({ params: { project: x.s.project.slug } }),
  flagsCreate: (x) => ({ params: { project: x.s.project.slug }, body: { slug: "new-checkout", type: "boolean" } }),
  flagsGet: (x) => ({ params: { project: x.s.project.slug, flag: "new-checkout" } }),
  flagsUpdate: (x) => ({ params: { project: x.s.project.slug, flag: "new-checkout" }, body: { description: "x" } }),
  flagsArchive: (x) => ({ params: { project: x.s.project.slug, flag: "new-checkout" } }),
  flagsUnarchive: (x) => ({ params: { project: x.s.project.slug, flag: "new-checkout" } }),
  flagsEnvironmentUpdate: (x) => ({ params: { project: x.s.project.slug, flag: "new-checkout", environment: "production" }, body: { enabled: true } }),
  flagsTokenGet: (x) => ({ params: appParams(x), query: { environment: "production" } }),
  flagsTokenRotate: (x) => ({ params: appParams(x), query: { environment: "production" } }),
  notificationsList: (x) => ({ params: { project: x.s.project.slug } }),
  notificationsCreate: (x) => ({ params: { project: x.s.project.slug }, body: { name: "ops", kind: "webhook", url: "https://hooks.example.test/x" } }),
  notificationsUpdate: (x) => ({ params: { project: x.s.project.slug, channel: "ops" }, body: { name: "ops2" } }),
  notificationsDelete: (x) => ({ params: { project: x.s.project.slug, channel: "ops" } }),
  notificationsTest: (x) => ({ params: { project: x.s.project.slug, channel: "ops" } }),
  notificationsDeliveries: (x) => ({ params: { project: x.s.project.slug } }),
  notificationsServerUpdate: () => ({ params: { channel: "ops" }, body: { name: "ops2" } }),
  notificationsServerDelete: () => ({ params: { channel: "ops" } }),
  notificationsServerTest: () => ({ params: { channel: "ops" } }),
  uploadsCreate: (x) => ({ params: appParams(x) }),
  tokensRevoke: (x) => ({ params: { token: x.tokenId } }),
  membersList: (x) => ({ params: { project: x.s.project.slug } }),
  membersSet: (x) => ({ params: { project: x.s.project.slug, user: x.memberId }, body: { role: "viewer" } }),
  membersRemove: (x) => ({ params: { project: x.s.project.slug, user: x.memberId } }),
  invitesRevoke: (x) => ({ params: { invite: x.inviteId } }),
  usersRemove: (x) => ({ params: { user: x.memberId } }),
  usageApp: (x) => ({ params: appParams(x) }),
  metricsApp: (x) => ({ params: appParams(x) }),
  analyticsApp: (x) => ({ params: appParams(x) }),
  analyticsSet: (x) => ({ params: appParams(x), body: { enabled: false } }),
  insightsApp: (x) => ({ params: appParams(x) }),
  insightsSet: (x) => ({ params: appParams(x), body: { enabled: false } }),
  usageProject: (x) => ({ params: { project: x.s.project.slug } }),
  protectionGet: (x) => ({ params: { project: x.s.project.slug } }),
  protectionSet: (x) => ({ params: { project: x.s.project.slug }, body: { mode: "off" } }),
  usersTwoFactorReset: (x) => ({ params: { user: x.memberId } }),
  drainsUpdate: () => ({ params: { drain: "main" }, body: { name: "main2" } }),
  drainsDelete: () => ({ params: { drain: "main" } }),
  drainsTest: () => ({ params: { drain: "main" } }),
  dnsConnectionsUpdate: () => ({ params: { connection: "main" }, body: { name: "main2" } }),
  dnsConnectionsDelete: () => ({ params: { connection: "main" } }),
  dnsConnectionsTest: () => ({ params: { connection: "main" } }),
  dnsRecordsList: () => ({ params: { zone: "example.com" } }),
  dnsRecordsAdd: () => ({ params: { zone: "example.com" }, body: { name: "www", type: "A", value: "192.0.2.1" } }),
  dnsRecordsUpdate: () => ({ params: { zone: "example.com", record: "rec1" }, body: { value: "192.0.2.2" } }),
  dnsRecordsRemove: () => ({ params: { zone: "example.com", record: "rec1" } }),
  dnsZoneImport: () => ({ params: { zone: "example.com" }, body: { zoneFile: "www A 192.0.2.1\n" } }),
  dnsZoneExport: () => ({ params: { zone: "example.com" } }),
  dnsZonesCreate: () => ({ params: { connection: "main" }, body: { name: "example.com" } }),
  dnsZoneCopy: () => ({ params: { zone: "example.com" }, body: { to: "main" } }),
  dnsNameserversGet: () => ({ params: { zone: "example.com" } }),
  dnsNameserversSet: () => ({ params: { zone: "example.com" }, body: { to: "main" } }),
  firewallGet: (x) => ({ params: { project: x.s.project.slug } }),
  firewallTraffic: (x) => ({ params: { project: x.s.project.slug } }),
  firewallUpdate: (x) => ({ params: { project: x.s.project.slug }, body: { attackChallenge: true } }),
  firewallRulesCreate: (x) => ({ params: { project: x.s.project.slug }, body: { name: "block", action: "deny", conditions: [{ field: "country", op: "is", values: ["NL"] }] } }),
  firewallRulesUpdate: (x) => ({ params: { project: x.s.project.slug, rule: "fwr_aaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: { enabled: false } }),
  firewallRulesDelete: (x) => ({ params: { project: x.s.project.slug, rule: "fwr_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  firewallRulesReorder: (x) => ({ params: { project: x.s.project.slug }, body: { order: ["fwr_aaaaaaaaaaaaaaaaaaaaaaaaaa"] } }),
  firewallBlocksCreate: (x) => ({ params: { project: x.s.project.slug }, body: { value: "203.0.113.0/24" } }),
  firewallBlocksDelete: (x) => ({ params: { project: x.s.project.slug, block: "203.0.113.0/24" } }),
  rolloutsList: (x) => ({ params: appParams(x) }),
  rolloutsSettingsGet: (x) => ({ params: appParams(x) }),
  rolloutsSettingsUpdate: (x) => ({ params: appParams(x), body: { enabled: false } }),
  rolloutsHold: (x) => ({ params: { ...appParams(x), rollout: "rol_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  rolloutsResume: (x) => ({ params: { ...appParams(x), rollout: "rol_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
  rolloutsPromote: (x) => ({ params: { ...appParams(x), rollout: "rol_aaaaaaaaaaaaaaaaaaaaaaaaaa" }, body: {} }),
  rolloutsAbort: (x) => ({ params: { ...appParams(x), rollout: "rol_aaaaaaaaaaaaaaaaaaaaaaaaaa" } }),
};
void ({} as RouteParams<Route> & RouteQuery<Route>);

const needsAuthorising = routeList.filter((r) => r.access.kind !== "public" && Object.keys(r.params.shape).length > 0);

let seeded: Seeded;
beforeAll(async () => {
  await t.reset();
  t.deps.rollouts = new RolloutManager({ db: t.db, clock: () => new Date(), ops: { syncRoutes: async () => undefined, retire: async () => undefined }, manual: true, retireGraceMs: 0 });
  const owner = await t.signedInOwner();
  const stranger = await t.signedIn({ organisationId: owner.organisationId, isOwner: false });
  const s = await seedDeployable(t.db, owner.organisationId);
  const d = await seedDeployment(t.db, s, owner.userId, { status: "failed", finishedAt: new Date() });
  const tok = await t.tokenFor(owner);
  const member = await seedUser(t.db, owner.organisationId, "not-a-real-hash", { isOwner: false });
  await t.db.insert(projectMember).values({ organisationId: owner.organisationId, projectId: s.project.id, userId: member.id, role: "developer" });
  const inv = await createInvite(t.db, { organisationId: owner.organisationId, createdByUserId: owner.userId, email: "new@example.test", projects: [{ projectId: s.project.id, role: "viewer" }], now: new Date() });
  seeded = { owner, stranger, s, deploymentId: d.id, tokenId: tok.tokenId, memberId: member.id, inviteId: inv.row.id };
});

const call = (route: Route, as: SignedIn, req: Req, dryRun: boolean) => t.call(route as never, {
  as, params: req.params as never, body: req.body as never,
  query: { ...req.query, ...(dryRun && route.method !== "GET" ? { dryRun: true } : {}) } as never,
});

const watched = ["invite", "user", "session", "project", "app", "environment", "deployment", "token", "audit_event", "job", "source_upload", "project_member", "env_var", "shared_env_var", "domain", "cron_job", "cron_run", "cron_secret", "service", "service_attachment", "bucket", "bucket_attachment", "backup", "flag", "flag_environment", "flag_token", "firewall_rule", "firewall_block", "firewall_setting"];
async function snapshot(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const table of watched) out[table] = (await t.db.execute(sql.raw(`select * from "${table}" t order by to_jsonb(t)::text`))).rows;
  return JSON.stringify(out);
}

describe("every non-public route with path parameters", () => {
  it("is covered by this test", () => {
    const missing = needsAuthorising.map((r) => r.operationId).filter((id) => !(id in requests));
    expect(missing, `add a request for these routes: ${missing.join(", ")}`).toEqual([]);
    const stale = Object.keys(requests).filter((id) => !needsAuthorising.some((r) => r.operationId === id));
    expect(stale).toEqual([]);
  });

  describe.each(needsAuthorising.map((r) => [r.operationId, r] as const))("%s", (operationId, route) => {
    it("calls authorize with the row's own organisation and project (dry run on changing routes)", async () => {
      const make = requests[operationId as keyof typeof routes]!;
      authorizeCalls.length = 0;
      const res = await call(route as Route, seeded.owner, make(seeded), true);
      expect(res.statusCode, res.body).not.toBe(500);
      const mine = authorizeCalls.filter((c) => c.operationId === operationId);
      expect(mine.length, `${operationId} answered ${res.statusCode} without authorising`).toBeGreaterThan(0);
      const accountScoped = Object.keys(requests).filter((id) => id.startsWith("storage") && !/Attach|Detach/.test(id));
      const projectScoped = !accountScoped.includes(operationId) && !["tokensRevoke", "backupsGet", "backupsDelete", "usersRemove", "usersTwoFactorReset", "envSharedDelete", "notificationsServerUpdate", "notificationsServerDelete", "notificationsServerTest", "drainsUpdate", "drainsDelete", "drainsTest", "dnsConnectionsUpdate", "dnsConnectionsDelete", "dnsConnectionsTest", "dnsRecordsList", "dnsRecordsAdd", "dnsRecordsUpdate", "dnsRecordsRemove", "dnsZoneImport", "dnsZoneExport", "dnsZonesCreate", "dnsZoneCopy", "dnsNameserversGet", "dnsNameserversSet"].includes(operationId);
      expect(mine.at(-1)!.target).toEqual({ organisationId: seeded.owner.organisationId, projectId: projectScoped ? seeded.s.project.id : null });
    });

    it("refuses a person with no access to the project and changes nothing", async () => {
      const make = requests[operationId as keyof typeof routes]!;
      const before = await snapshot();
      const res = await call(route as Route, seeded.stranger, make(seeded), false);
      expect([403, 404], res.body).toContain(res.statusCode);
      expect(await snapshot()).toBe(before);
    });
  });
});
