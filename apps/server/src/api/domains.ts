import { and, asc, eq, inArray, or } from "drizzle-orm";
import type { DomainDnsOutcome } from "@onenomad/schema/entities/domain";
import { branchProblem, defaultRedirectStatus, domainProblem, isWildcard, redirectProblem, redirectsHere, wildcardNote, wildcardOf, wwwPair } from "@onenomad/schema/entities/domain";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import type { RouteBody } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { denialToError, filterVisibleProjectIds, loadMemberProjectIds, type Principal } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { app as appTable, domain, environment, project as projectTable } from "../db/schema.ts";
import { githubSourceOf, hasBranch } from "../github/source.ts";
import { publicCheck, runDomainCheck } from "../domains/checker.ts";
import { checkNames, createRecords, describeAdd, dnsViews, freshConnections, keepRecords, managedZone, planZones, removeRecords, rememberedFor, type Env as DnsEnv } from "../domains/managed-dns.ts";
import { syncDomainRoutes } from "../domains/routes.ts";
import { checkOf, dnsTargets, redirectOf, toDomain } from "../domains/view.ts";
import { urlFor } from "../projects/address.ts";
import { removeDomainRoute, setWildcardCertificates } from "../proxy/caddy.ts";
import { validationFailed } from "../http/errors.ts";
import type { Config, Deps } from "../http/deps.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { findProject, findProjectAndApp, type AppRow } from "../projects/lookup.ts";
import { refreshProtection } from "../protection/refresh.ts";

type DomainRow = typeof domain.$inferSelect;
type DomainAddBody = RouteBody<typeof routes.domainsAdd>;
type DomainUpdateBody = RouteBody<typeof routes.domainsUpdate>;
type RedirectStatus = NonNullable<DomainRow["redirectStatus"]>;
type DomainRoute = typeof routes.domainsList | typeof routes.domainsAdd | typeof routes.domainsUpdate | typeof routes.domainsVerify | typeof routes.domainsRemove | typeof routes.domainsDnsCheck | typeof routes.domainsDnsRecord;

/** The app and the caller. Authorises before anything is read or written. */
async function open(ctx: Ctx<DomainRoute>) {
  const { project: proj, app } = await findProjectAndApp(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
  const principal = await ctx.authorize({ organisationId: app.organisationId, projectId: proj.id });
  return { proj, app, principal };
}

const notFound = () => new ApiException(apiError("not_found"));

/** A domain of this app by its name or id. Another app's domain is not found: its existence is not told. */
async function findDomain(ctx: Ctx<typeof routes.domainsVerify | typeof routes.domainsUpdate | typeof routes.domainsRemove | typeof routes.domainsDnsRecord>, appId: string) {
  const ref = ctx.params.domain.toLowerCase().replace(/\.$/, "");
  const [row] = await ctx.deps.db.select().from(domain).where(and(eq(domain.appId, appId), or(eq(domain.hostname, ref), eq(domain.id, ctx.params.domain))));
  if (!row) throw notFound();
  return row;
}

/** A name the platform itself answers on: the server's own host, and (domain mode) the domain and everything under it. A wildcard is one when it would cover any of those. */
function platformName(hostname: string, config: { publicBaseUrl: string; appsDomain?: string | null }): boolean {
  const own = new URL(config.publicBaseUrl).hostname.toLowerCase();
  const d = config.appsDomain?.toLowerCase();
  if (isWildcard(hostname)) {
    const base = hostname.slice(2);
    return wildcardOf(own) === hostname || (!!d && (wildcardOf(d) === hostname || base === d || base.endsWith(`.${d}`)));
  }
  return hostname === own || (!!d && (hostname === d || hostname.endsWith(`.${d}`)));
}

const taken = () => new ApiException(apiError("conflict", { reason: "domain_taken" }, {
  message: "That name is already in use by an app on this server.",
  hint: "A name serves one app. Remove it from the other app first, or use a different name.",
}));


const bodyProblem = (path: string, message: string) => validationFailed([{ in: "body", path, message }]);

/**
 * Whether this caller acts for the whole account: the owner, but not through a token limited to some projects. Only they change the account's DNS (the DNS routes
 * refuse that token too: a zone is not one project's) and add a name under another project's wildcard.
 */
const wholeAccount = (p: Principal): boolean => p.isOwner && !(p.kind === "token" && p.projectIds !== null);

/**
 * What DNS work a call may do (task 12.3). Records are the account's DNS, which only the owner changes (the DNS routes say owner): an owner gets them by default, anyone else gets
 * none, and asking for them outright (`wanted` true) is refused before anything is written. Nothing to do when the caller asked for none.
 */
function dnsEnv(deps: Deps, principal: Principal, ip: string | null, wanted: boolean | undefined): DnsEnv | null {
  if (wanted === false) return null;
  if (!wholeAccount(principal)) {
    if (wanted) throw new ApiException(denialToError({ code: "forbidden", needs: principal.isOwner ? "unlimited_token" : "owner" }));
    return null;
  }
  return { db: deps.db, key: deps.key, config: deps.config, by: principal, ip, log: deps.log, resolver: deps.resolver };
}

const viewOf = async (db: Db, organisationId: string, row: { id: string; hostname: string }) => (await dnsViews(db, organisationId, [row])).get(row.id) ?? null;

type Sibling = { hostname: string; redirectTo: string | null; branch: string | null };
const siblingsOf = (db: Db, appId: string): Promise<Sibling[]> => db.select({ hostname: domain.hostname, redirectTo: domain.redirectTo, branch: domain.branch }).from(domain).where(eq(domain.appId, appId));

/** The branch a domain is set to: the one asked for (null: production), else, for a domain that redirects to another, its target's (it stays in the target's environment), else what it has. */
const branchOf = (siblings: Sibling[], asked: string | null | undefined, redirectTo: string | null | undefined, current: string | null): string | null =>
  asked !== undefined ? asked : typeof redirectTo === "string" ? siblings.find((r) => r.hostname === redirectTo)?.branch ?? null : current;

/** The redirect of a domain, checked against the app's other domains and the branch it is to be in; a problem is a validation error on `redirectTo`. */
function checkRedirect(siblings: Sibling[], hostname: string, to: string, branch: string | null): void {
  const problem = redirectProblem(siblings, hostname, to, branch);
  if (problem) throw bodyProblem("redirectTo", problem);
}

const environmentOf = (branch: string | null): string => (branch === null ? "production" : `preview of ${branch}`);
const redirectStatusOf = (to: string | null, asked: RedirectStatus | undefined | null): RedirectStatus | null => (to ? asked ?? defaultRedirectStatus : null);

/** What an add does, once checked: the names (and where each redirects to), and the branch. */
async function planAdd(db: Db, config: Config, app: AppRow, principal: Principal, body: DomainAddBody): Promise<{ added: { hostname: string; redirectTo: string | null }[]; branch: string | null }> {
  const { hostname, pair, redirectTo, redirectStatus } = body;
  const names = pair ? wwwPair(hostname) : null;
  for (const name of [hostname, ...(names ? [names.apex, names.www] : [])]) {
    if (platformName(name, config)) {
      throw bodyProblem("hostname", "That name is one the platform itself answers on (the server's own address or the domain apps get their addresses under). Use a name of your own.");
    }
  }
  const [existing] = await db.select().from(domain).where(eq(domain.hostname, hostname));
  if (existing) {
    if (existing.appId === app.id) {
      throw new ApiException(apiError("conflict", { reason: "domain_exists" }, { message: `${hostname} is already added to this app.`, hint: "Verify it with the domains verify command, or list the app's domains to see its record." }));
    }
    throw taken();
  }
  // A name under another project's wildcard is that project's: an exact domain beats the wildcard, and where the wildcard's DNS already points here it would verify at
  // once and take the name's visitors. The wildcard's own project adds names under it, and so does the owner.
  const wildcards = [hostname, ...(names ? [names.apex, names.www] : [])].flatMap((name) => wildcardOf(name) ?? []);
  if (wildcards.length && !wholeAccount(principal)) {
    const over = await db.select({ projectId: appTable.projectId }).from(domain).innerJoin(appTable, eq(appTable.id, domain.appId)).where(inArray(domain.hostname, wildcards));
    if (over.some((w) => w.projectId !== app.projectId)) throw taken();
  }
  const siblings = await siblingsOf(db, app.id);
  const branch = branchOf(siblings, body.branch, redirectTo, null);
  let added = [{ hostname, redirectTo: redirectTo ?? null }];
  if (pair) {
    if (!names) throw bodyProblem("pair", isWildcard(hostname) ? "A wildcard has no www pair: add it on its own." : "A pair is an apex (example.com) and its www: give one of the two.");
    if (redirectTo) throw bodyProblem("redirectTo", "A pair decides which half redirects: leave redirectTo out.");
    const half = (h: "apex" | "www") => ({ hostname: names[h], redirectTo: h === "apex" ? (pair === "apex-to-www" ? names.www : null) : (pair === "www-to-apex" ? names.apex : null) });
    const [mine, other] = names.added === "apex" ? [half("apex"), half("www")] : [half("www"), half("apex")];
    const [elsewhere] = await db.select({ appId: domain.appId }).from(domain).where(eq(domain.hostname, other.hostname));
    if (elsewhere?.appId === app.id) throw bodyProblem("pair", `${other.hostname} is already added to this app. Add ${hostname} on its own, then use update to make one redirect to the other.`);
    if (elsewhere) throw taken();
    added = [mine, other];
  } else if (redirectTo) {
    checkRedirect(siblings, hostname, redirectTo, branch);
  }
  if (redirectStatus && !added.some((a) => a.redirectTo)) throw bodyProblem("redirectStatus", "A status is for a redirect: give redirectTo, or a pair that redirects.");
  return { added, branch };
}

/** What an update does, once checked: where the domain redirects (null: it serves the app), with which status, and its branch. */
async function planUpdate(db: Db, row: DomainRow, body: DomainUpdateBody): Promise<{ to: string | null; status: RedirectStatus | null; branch: string | null }> {
  const { redirectTo: asked, redirectStatus: askedStatus, branch: askedBranch } = body;
  if (asked === undefined && askedStatus === undefined && askedBranch === undefined) throw bodyProblem("redirectTo", "Say what to change: redirectTo (a domain, or null to serve the app again), redirectStatus or branch.");
  const to = (asked === undefined ? row.redirectTo : asked) || null;
  if (!to && askedStatus !== undefined) throw bodyProblem("redirectStatus", "A status is for a redirect: give redirectTo too.");
  const siblings = await siblingsOf(db, row.appId);
  const branch = branchOf(siblings, askedBranch, asked, row.branch);
  if (to) checkRedirect(siblings, row.hostname, to, branch);
  const apart = branchProblem(siblings, row.hostname, branch);
  if (apart) throw bodyProblem("branch", apart);
  return { to, status: redirectStatusOf(to, askedStatus ?? row.redirectStatus), branch };
}

/**
 * A note for a domain set to a branch the app's repository does not have and that has no preview yet (it may be created later, so the domain is kept): null otherwise, and when
 * GitHub cannot be asked (the app is not from GitHub, GitHub is not connected, or it did not answer).
 */
async function branchNote(deps: Deps, app: AppRow, branch: string | null): Promise<string | null> {
  const source = githubSourceOf(app);
  if (branch === null || !source) return null;
  const [preview] = await deps.db.select({ id: environment.id }).from(environment).where(and(eq(environment.appId, app.id), eq(environment.kind, "preview"), eq(environment.branch, branch)));
  if (preview || (await hasBranch(deps, app.organisationId, source, branch)) !== false) return null;
  return `${source.repo} has no branch "${branch}" and the app has no preview of it. The domain has no route until the branch exists and is deployed; check the name if that is not what you meant.`;
}

const previewNote = (branch: string): string => `It serves the ${branch} preview: it has no route while that branch has nothing live, and it is protected as a preview address.`;

export default (handle: Registrar) => {
  // Every domain of the projects the caller can see: no DNS targets here (they need the app's server), so a server without an IPv4 address still lists.
  handle(routes.domainsListAll, async (ctx) => {
    const { db, config } = ctx.deps;
    const principal = ctx.principal!;
    const orgId = principal.organisationId;
    let ids: string[];
    if (ctx.query.project) {
      const proj = await findProject(db, orgId, ctx.query.project);
      await ctx.authorize({ organisationId: orgId, projectId: proj.id });
      ids = [proj.id];
    } else {
      const all = (await db.select({ id: projectTable.id }).from(projectTable).where(eq(projectTable.organisationId, orgId))).map((r) => r.id);
      ids = filterVisibleProjectIds(principal, all, await loadMemberProjectIds(db, principal));
    }
    if (!ids.length) return { items: [] };
    const rows = await db.select({ d: domain, p: projectTable, a: appTable }).from(domain)
      .innerJoin(appTable, eq(appTable.id, domain.appId)).innerJoin(projectTable, eq(projectTable.id, appTable.projectId))
      .where(inArray(appTable.projectId, ids)).orderBy(asc(domain.hostname));
    const views = await dnsViews(db, orgId, rows.map((r) => r.d));
    return {
      items: rows.map(({ d, p, a }) => {
        const url = urlFor(config, d.hostname);
        return {
          id: d.id as `dom_${string}`, hostname: d.hostname,
          project: { id: p.id as `prj_${string}`, slug: p.slug, name: p.name }, app: { id: a.id as `app_${string}`, slug: a.slug, name: a.name },
          environment: d.branch === null ? "production" as const : "preview" as const, branch: d.branch, status: d.status, redirect: redirectOf(d),
          check: checkOf(d), misconfiguredSince: d.misconfiguredSince?.toISOString() ?? null, dns: views.get(d.id) ?? null, certificate: d.status !== "verified" ? "pending" as const : url.startsWith("https:") ? "managed" as const : "none" as const,
          url, verifiedAt: d.verifiedAt?.toISOString() ?? null, createdAt: d.createdAt.toISOString(),
        };
      }),
    };
  });

  handle(routes.domainsList, async (ctx) => {
    const { db, config } = ctx.deps;
    const { app } = await open(ctx);
    const rows = await db.select().from(domain).where(eq(domain.appId, app.id)).orderBy(asc(domain.hostname));
    if (rows.length === 0) return { items: [] };
    const targets = await dnsTargets(db, config, app);
    const views = await dnsViews(db, app.organisationId, rows);
    return { items: rows.map((r) => toDomain(r, targets, config, views.get(r.id) ?? null)) };
  });

  handle(routes.domainsAdd, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const { added, branch } = await planAdd(db, config, app, principal, ctx.body);
    const targets = await dnsTargets(db, config, app);
    const where = `${proj.slug}/${app.slug}`;
    const status = (to: string | null) => redirectStatusOf(to, ctx.body.redirectStatus);
    const shown = (name: string, to: string | null) => toDomain({ id: "", organisationId: app.organisationId, appId: app.id, hostname: name, status: "pending", redirectTo: to, redirectStatus: status(to), branch, lastCheckedAt: null, lastCheckPassed: null, lastCheckFound: [], lastCheckMessage: null, misconfiguredSince: null, verifiedAt: null, createdAt: clock() }, targets, config, null);
    const note = await branchNote(ctx.deps, app, branch);
    // The records are read from the provider before anything is written, so a dry run and the add see the same zone; a zone that cannot be read comes back as a warning, not a refusal.
    const dnsFor = dnsEnv(ctx.deps, principal, ctx.ip, ctx.body.dnsRecord);
    const plans = dnsFor ? await planZones(dnsFor, app.organisationId, added.map((a) => a.hostname), targets.serverIp) : [];
    const replace = ctx.body.replaceDnsRecord ?? false;

    if (ctx.dryRun) {
      const dnsPlan = describeAdd(plans, replace);
      return ctx.plan({
        summary: `Would add ${added.map((a) => a.hostname).join(" and ")} to ${where}.`,
        wouldDo: [...added.map(({ hostname, redirectTo: to }) => {
          const preview = shown(hostname, to);
          return { action: "add domain", target: `${where} ${hostname}`, detail: { environment: environmentOf(branch), record: `${preview.record.type} ${preview.record.name} ${preview.record.value}`, ...(preview.alternative ? { alternative: `${preview.alternative.type} ${preview.alternative.name} ${preview.alternative.value}` } : {}), ...(to ? { redirect: `${status(to)} to ${to}` } : {}) } };
        }), ...dnsPlan.wouldDo],
        warnings: [
          "Each stays pending until its DNS record exists and the domain is verified.",
          ...added.filter((a) => isWildcard(a.hostname)).map((a) => wildcardNote(a.hostname)),
          ...added.filter((a) => a.redirectTo).map((a) => `${a.hostname} sends its visitors to ${a.redirectTo}, which must be verified too before they arrive.`),
          ...(branch === null ? [] : [previewNote(branch)]),
          ...(note ? [note] : []),
          ...dnsPlan.warnings,
        ],
      });
    }

    const rows = await db.transaction(async (tx) => {
      const inserted = [];
      for (const { hostname, redirectTo: to } of added) {
        const [created] = await tx.insert(domain).values({ id: newId(idPrefixes.domain), organisationId: app.organisationId, appId: app.id, hostname, redirectTo: to, redirectStatus: status(to), branch, createdAt: clock() })
          .onConflictDoNothing({ target: domain.hostname }).returning();
        if (!created) throw taken(); // another request added the same name between the check above and here
        await recordAudit(tx, {
          by: principal, action: routeAuditAction.domainsAdd!, target: { type: "domain", id: created.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
          detail: { hostname, app: app.slug, project: proj.slug, branch, ...(to ? { redirectTo: to, redirectStatus: status(to) } : {}) },
        });
        inserted.push(created);
      }
      return inserted;
    });
    // The domain is added and committed; its records come second, so a provider's refusal is a warning on a successful add. When a record exists (made now, or right already) the domain
    // is checked at once: it verifies now if DNS has caught up, and otherwise at the checker's next pass (a minute apart for the first hour).
    let dnsRecords: DomainDnsOutcome | null = null;
    let current = rows;
    if (dnsFor && plans.length) {
      dnsRecords = await createRecords(dnsFor, plans, replace, new Map(rows.map((r) => [r.hostname, r.id])));
      if (dnsRecords.created.length || dnsRecords.kept.length) {
        current = await Promise.all(rows.map((r) => runDomainCheck({ db, config, clock, resolver: ctx.deps.resolver, log: ctx.deps.log }, { row: r, theApp: app, proj }, { by: principal, ip: ctx.ip, manual: false }).then((c) => c.row, () => r)));
      }
    }
    const views = await dnsViews(db, app.organisationId, current);
    const [first, second] = current;
    return { ...toDomain(first!, targets, config, views.get(first!.id) ?? null), companion: second ? toDomain(second, targets, config, views.get(second.id) ?? null) : null, warning: note, dnsRecords };
  });

  handle(routes.domainsUpdate, async (ctx) => {
    const { db, config } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findDomain(ctx, app.id);
    const { to, status, branch } = await planUpdate(db, row, ctx.body);
    const where = `${proj.slug}/${app.slug} ${row.hostname}`;
    const note = await branchNote(ctx.deps, app, branch);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: to ? `Would make ${row.hostname} redirect to ${to} with ${status}.` : `Would make ${row.hostname} serve ${branch === null ? `${proj.slug}/${app.slug}` : `the ${branch} preview of ${proj.slug}/${app.slug}`}.`,
        wouldDo: [
          { action: "update domain", target: where, detail: { ...(to ? { redirect: `${status} to ${to}` } : { redirect: "none" }), environment: environmentOf(branch) } },
          ...(row.status === "verified" ? [{ action: "route domain", target: where }] : []),
        ],
        warnings: [...(row.status === "verified" ? [] : ["It is not verified yet, so the change shows once it is."]), ...(note ? [note] : [])],
      });
    }

    const updated = await db.transaction(async (tx) => {
      const [changed] = await tx.update(domain).set({ redirectTo: to, redirectStatus: status, branch }).where(eq(domain.id, row.id)).returning();
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.domainsUpdate!, target: { type: "domain", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { hostname: row.hostname, app: app.slug, project: proj.slug, redirectTo: to, redirectStatus: status, branch },
      });
      return changed!;
    });
    // After the row, as in verify: if Caddy cannot be reached the call fails, the change stays, and the next sync (a deploy, a verify, a start) puts the route right.
    if (row.status === "verified") {
      if (branch !== row.branch) await refreshProtection(db, proj.id, ctx.deps.log); // a branch domain is a preview address, a production one is not (Q-27)
      await syncDomainRoutes(db, { adminUrl: config.caddyAdminUrl }, { appId: app.id });
    }
    return { ...toDomain(updated, await dnsTargets(db, config, app), config, await viewOf(db, app.organisationId, updated)), warning: note };
  });

  handle(routes.domainsVerify, async (ctx) => {
    const { db, config, clock, resolver } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findDomain(ctx, app.id);
    const where = `${proj.slug}/${app.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would check DNS for ${row.hostname} and, if it points at this server, verify it and route it to ${where}.`,
        wouldDo: [
          { action: "check dns", target: row.hostname },
          ...(row.status === "pending" ? [{ action: "verify domain", target: `${where} ${row.hostname}` }] : []),
          { action: "route domain", target: `${where} ${row.hostname}`, detail: { certificate: config.appsDomain || config.ipTls ? "requested from Let's Encrypt" : "none: plain http" } },
        ],
        warnings: [],
      });
    }

    // The same check the server makes on its own in the background (domains/checker.ts); here it is audited as done by the caller.
    const { row: after, check, targets } = await runDomainCheck({ db, config, clock, resolver, log: ctx.deps.log }, { row, theApp: app, proj }, { by: principal, ip: ctx.ip, manual: true });
    const dns = await viewOf(db, app.organisationId, after);
    if (!check.passed) return { domain: toDomain(after, targets, config, dns), check: publicCheck(check) };
    const secure = !!(config.appsDomain || config.ipTls);
    const note = isWildcard(row.hostname)
      ? `Every name one label below it now serves the app${secure ? ", each getting a certificate from Let's Encrypt on its first visit (the first visit to a new name waits a moment)" : " over plain http, as this server has no domain"}; a domain added on its own wins over it.`
      : secure ? "A certificate is requested from Let's Encrypt for this name; the first visits may wait a moment for it."
      : "This server has no domain, so the name is served over plain http.";
    return { domain: toDomain(after, targets, config, dns), check: { ...publicCheck(check), message: `${check.message} ${note}` } };
  });

  // Owner only (routeRoles), like every DNS route: the zones and their records are the account's.
  handle(routes.domainsDnsCheck, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const { app, principal } = await open(ctx);
    const hostname = ctx.query.hostname.trim().toLowerCase().replace(/\.$/, "");
    const problem = domainProblem(hostname);
    if (problem) throw validationFailed([{ in: "query", path: "hostname", message: problem }]);
    const pair = ctx.query.pair ? wwwPair(hostname) : null;
    const names = pair ? [hostname, pair.added === "apex" ? pair.www : pair.apex] : [hostname];
    const targets = await dnsTargets(db, config, app);
    return checkNames(dnsEnv(ctx.deps, principal, ctx.ip, true)!, app.organisationId, names, targets.serverIp, clock());
  });

  handle(routes.domainsDnsRecord, async (ctx) => {
    const { db, config, clock } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findDomain(ctx, app.id);
    const env = dnsEnv(ctx.deps, principal, ctx.ip, true)!;
    const targets = await dnsTargets(db, config, app);
    const conns = await freshConnections(env, app.organisationId, [row.hostname], clock());
    if (!managedZone(conns, row.hostname)) {
      const [item] = (await checkNames(env, app.organisationId, [row.hostname], targets.serverIp, clock())).items;
      throw new ApiException(apiError("conflict", { reason: "domain_dns_unmanaged" }, {
        message: `Basecamp cannot change DNS for ${row.hostname}. ${item?.note ?? ""}`.trim(),
        hint: `Create ${row.hostname}'s record by hand where its DNS is served: A ${row.hostname} ${targets.serverIp}. Nothing was changed.`,
      }));
    }
    const plans = await planZones(env, app.organisationId, [row.hostname], targets.serverIp, conns);
    const replace = ctx.body.replace ?? false;
    if (ctx.dryRun) {
      const planned = describeAdd(plans, replace);
      return ctx.plan({ summary: `Would make the DNS record of ${row.hostname} (${proj.slug}/${app.slug}).`, wouldDo: planned.wouldDo, warnings: planned.warnings });
    }
    const dnsRecords = await createRecords(env, plans, replace, new Map([[row.hostname, row.id]]));
    await recordAudit(db, {
      by: principal, action: routeAuditAction.domainsDnsRecord!, target: { type: "domain", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
      detail: { hostname: row.hostname, replace, zone: dnsRecords.zone, created: dnsRecords.created.length, kept: dnsRecords.kept.length, replaced: dnsRecords.replaced.length, conflicts: dnsRecords.conflicts.length },
    });
    let after = row;
    if (dnsRecords.created.length || dnsRecords.kept.length) {
      after = await runDomainCheck({ db, config, clock, resolver: ctx.deps.resolver, log: ctx.deps.log }, { row, theApp: app, proj }, { by: principal, ip: ctx.ip, manual: false }).then((c) => c.row, () => row);
    }
    return { domain: toDomain(after, targets, config, await viewOf(db, app.organisationId, after)), dnsRecords };
  });

  handle(routes.domainsRemove, async (ctx) => {
    const { db, config } = ctx.deps;
    const { proj, app, principal } = await open(ctx);
    const row = await findDomain(ctx, app.id);
    const where = `${proj.slug}/${app.slug} ${row.hostname}`;
    // Checked before a dry run too: the plan must not promise what the call would refuse.
    const behind = redirectsHere(await db.select({ hostname: domain.hostname, redirectTo: domain.redirectTo, branch: domain.branch }).from(domain).where(eq(domain.appId, app.id)), row.hostname);
    if (behind.length) {
      throw new ApiException(apiError("conflict", { reason: "domain_redirect_target", redirectedFrom: behind }, {
        message: `${behind.join(", ")} redirect${behind.length === 1 ? "s" : ""} to ${row.hostname}, so it cannot be removed.`,
        hint: `Remove ${behind.length === 1 ? "that domain" : "those domains"} first, or change where ${behind.length === 1 ? "it" : "they"} redirect${behind.length === 1 ? "s" : ""} with the domains update command.`,
      }));
    }
    // The records Basecamp made for it, and only those (default on). A dry run reads the provider to say which would go and which would stay.
    const made = await rememberedFor(db, row.id);
    const dnsFor = made.length ? dnsEnv(ctx.deps, principal, ctx.ip, ctx.query.dnsRecords) : null;
    // Records that are not touched are still listed, with why, so a removal never orphans them silently.
    const keptWhy = wholeAccount(principal) ? "you asked to keep them (dnsRecords is false)" : "only the account owner changes DNS records; remove them by hand or ask the owner";
    if (ctx.dryRun) {
      const dns = dnsFor ? await removeRecords(dnsFor, made, row.hostname, true) : made.length ? keepRecords(made, keptWhy) : null;
      return ctx.plan({
        summary: `Would remove the domain ${row.hostname} from ${proj.slug}/${app.slug}${dns?.removed.length ? ` and ${dns.removed.length === 1 ? "its DNS record" : `its ${dns.removed.length} DNS records`}` : ""}.`,
        wouldDo: [{ action: "remove domain", target: where }, ...(dns?.removed ?? []).map((r) => ({ action: "delete DNS record", target: r.name, detail: { record: `${r.type} ${r.value}` } }))],
        warnings: ["It stops answering at once. Its certificate stays in the proxy's storage.",
          ...(dns?.left ?? []).map((r) => `${r.type} ${r.name} -> ${r.value} stays at the provider: ${r.why}`)],
      });
    }
    // The route first: it is repeatable, so a proxy that cannot be reached leaves the domain exactly as it was.
    if (row.status === "verified") await removeDomainRoute(row.hostname, { adminUrl: config.caddyAdminUrl });
    await db.transaction(async (tx) => {
      await tx.delete(domain).where(eq(domain.id, row.id));
      await recordAudit(tx, {
        by: principal, action: routeAuditAction.domainsRemove!, target: { type: "domain", id: row.id }, organisationId: app.organisationId, projectId: proj.id, ip: ctx.ip,
        detail: { hostname: row.hostname, app: app.slug, project: proj.slug },
      });
    });
    if (row.status === "verified" && isWildcard(row.hostname)) {
      // Its certificate policy goes too; the other wildcards keep theirs.
      const rest = (await db.select({ hostname: domain.hostname }).from(domain).where(eq(domain.status, "verified"))).map((r) => r.hostname).filter(isWildcard);
      await setWildcardCertificates(rest, { adminUrl: config.caddyAdminUrl });
    }
    // The records go after the domain, so a proxy that cannot be reached fails before anything at the provider is touched; a provider that cannot be reached leaves them, with the reason.
    const dns = dnsFor ? await removeRecords(dnsFor, made, row.hostname, false) : made.length ? keepRecords(made, keptWhy) : null;
    return { id: row.id as `dom_${string}`, deleted: true as const, dns };
  });
};
