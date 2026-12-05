import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { isWildcard } from "@onenomad/schema/entities/domain";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { takeLease } from "../cron/scheduler.ts";
import { recordAudit, serverOrigin, type ServerOrigin } from "../audit.ts";
import type { Principal } from "../auth/authorize.ts";
import type { Db } from "../db/client.ts";
import { app, appEvent, domain, project, user } from "../db/schema.ts";
import type { Config } from "../http/deps.ts";
import { logError, type Logger } from "../logger.ts";
import type { AppRow } from "../projects/lookup.ts";
import { refreshProtection } from "../protection/refresh.ts";
import { sleep } from "../sleep.ts";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../usage/maths.ts";
import { checkDomain, systemResolver, type DomainCheck, type Resolver } from "./dns.ts";
import { syncDomainRoutes } from "./routes.ts";
import { dnsTargets, type DnsTargets } from "./view.ts";

// Domains that check themselves (11.3). One timer in the server process with a database lease (a second process would wait), and one pass at a time. The lease is only 30 seconds,
// so a pass renews it before each domain and stops the moment it finds it lost: a slow resolver cannot leave two processes checking at once.
// Every `tickMs` it finds the domains whose next check has come and checks them a few at a time:
//   - a pending domain every minute for the first hour after it was added, then every 15 minutes for 14 days, then hourly; when its DNS is right it verifies
//     itself, exactly as the Verify button does (`runDomainCheck` is the one place that does it);
//   - a verified domain hourly. One whose DNS no longer points here is flagged (`misconfigured_since`) and one `domain.misconfigured` event is written; it keeps its
//     route, so the site goes on being served. When DNS is right again the flag is cleared and one `domain.recovered` follows.
// An answer that could not be read (a timeout, a broken resolver) says nothing about where the name points, so it changes no state.

export const CHECK_TICK_MS = 30_000;
export const CHECK_CONCURRENCY = 5;
const MAX_PER_PASS = 200;
const LEASE = "domains";
const FIRST_HOUR_MS = HOUR_MS;
const QUARTER_HOUR_MS = 15 * MINUTE_MS;
const BACK_OFF_AFTER_MS = FIRST_HOUR_MS + 14 * DAY_MS;

/** How long after its last check a domain is checked again. `dueNow` is the same rule as a where clause: change both together (the checker's test compares them). */
export function checkEvery(d: { status: string; createdAt: Date }, now: Date): number {
  if (d.status === "verified") return HOUR_MS;
  const age = now.getTime() - d.createdAt.getTime();
  return age < FIRST_HOUR_MS ? MINUTE_MS : age < BACK_OFF_AFTER_MS ? QUARTER_HOUR_MS : HOUR_MS;
}

/** The domains whose next check has come at `now`: never checked, or last checked longer ago than `checkEvery`. */
const dueNow = (now: Date) => {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  return or(
    isNull(domain.lastCheckedAt),
    lte(domain.lastCheckedAt, ago(HOUR_MS)), // verified, or pending past the back-off
    and(eq(domain.status, "pending"), or(
      and(gt(domain.createdAt, ago(FIRST_HOUR_MS)), lte(domain.lastCheckedAt, ago(MINUTE_MS))),
      and(gt(domain.createdAt, ago(BACK_OFF_AFTER_MS)), lte(domain.lastCheckedAt, ago(QUARTER_HOUR_MS))),
    )),
  );
};

export interface DomainCheckDeps {
  db: Db;
  config: Pick<Config, "caddyAdminUrl" | "appsDomain">;
  clock: () => Date;
  /** Default: the machine's DNS. */
  resolver?: Resolver;
  log?: Logger | undefined;
  /** Puts Caddy's routes right for the app. Default: `syncDomainRoutes` against the configured Caddy. */
  sync?: (appId: string) => Promise<unknown>;
}

type Row = typeof domain.$inferSelect;
/** What a check is of: the domain, its app, and the app's project. */
export interface CheckSubject { row: Row; theApp: AppRow; proj: { id: string; slug: string } }

/** A check as the API shows it: without the checker's own note about unreadable answers. */
export const publicCheck = (c: DomainCheck): Omit<DomainCheck, "unreadable"> => ({ passed: c.passed, expected: c.expected, found: c.found, message: c.message });

/**
 * The DNS check of a name. A wildcard is checked with a random name under it, one nobody has a record for: it passes only when the wildcard record itself answers (the apex or a record
 * of one name would not), and the answer is worded for the wildcard, not for the name made up.
 */
export async function checkPointsHere(r: Resolver, hostname: string, targets: DnsTargets): Promise<DomainCheck> {
  if (!isWildcard(hostname)) return checkDomain(r, hostname, targets);
  const probe = `nd-${randomBytes(6).toString("hex")}.${hostname.slice(2)}`;
  const c = await checkDomain(r, probe, targets);
  return { ...c, expected: c.expected.replaceAll(probe, hostname), message: c.message.replaceAll(probe, hostname) };
}

/**
 * Checks one domain's DNS and records the result: the last check, and the state it changes.
 *   - a pending domain whose DNS is right becomes verified (audited as done by `by`), and its routes and protection are set;
 *   - a verified domain whose DNS is wrong is flagged `misconfigured_since` with one `domain.misconfigured` event, and keeps its route;
 *   - a flagged domain whose DNS is right again is cleared with one `domain.recovered` event.
 * The flag, the clearing and the verifying are claimed with a conditional update, so a check by hand and the background one at the same moment write one event, one audit row and one protection refresh.
 * `manual`: someone pressed Verify, so a passing check is audited and puts the routes right even for a domain that was already verified.
 */
export async function runDomainCheck(d: DomainCheckDeps, { row, theApp, proj }: CheckSubject, o: { by: Principal | ServerOrigin; ip?: string | null; manual: boolean }): Promise<{ row: Row; check: DomainCheck; targets: DnsTargets }> {
  const targets = await dnsTargets(d.db, d.config, theApp);
  const check = await checkPointsHere(d.resolver ?? systemResolver, row.hostname, targets);
  const now = d.clock();
  const verifies = check.passed && row.status !== "verified";
  const flags = !check.passed && !check.unreadable && row.status === "verified";
  const clears = check.passed && row.misconfiguredSince !== null;
  const event = (type: "domain.misconfigured" | "domain.recovered", detail: Record<string, unknown>) =>
    ({ id: newId(idPrefixes.event), organisationId: theApp.organisationId, projectId: proj.id, appId: theApp.id, type, subjectId: row.id, createdAt: now, detail: { hostname: row.hostname, ...detail } });

  const { updated, audited } = await d.db.transaction(async (tx) => {
    if (flags) {
      const claimed = await tx.update(domain).set({ misconfiguredSince: now }).where(and(eq(domain.id, row.id), isNull(domain.misconfiguredSince))).returning({ id: domain.id });
      if (claimed.length) await tx.insert(appEvent).values(event("domain.misconfigured", { found: check.found, message: check.message, record: `A ${row.hostname} ${targets.serverIp}` }));
    }
    if (clears) {
      const claimed = await tx.update(domain).set({ misconfiguredSince: null }).where(and(eq(domain.id, row.id), isNotNull(domain.misconfiguredSince))).returning({ id: domain.id });
      if (claimed.length) await tx.insert(appEvent).values(event("domain.recovered", { downSince: row.misconfiguredSince!.toISOString(), downMs: now.getTime() - row.misconfiguredSince!.getTime() }));
    }
    const result = { lastCheckedAt: now, lastCheckPassed: check.passed, lastCheckFound: check.found, lastCheckMessage: check.message };
    // Verifying is claimed too: of two checks that both saw it pending, one wins and writes the audit row; the other only records its result.
    const claimed = verifies ? (await tx.update(domain).set({ ...result, status: "verified", verifiedAt: row.verifiedAt ?? now }).where(and(eq(domain.id, row.id), eq(domain.status, "pending"))).returning())[0] : undefined;
    const changed = claimed ?? (await tx.update(domain).set(result).where(eq(domain.id, row.id)).returning())[0];
    const audited = !!changed && check.passed && (verifies ? !!claimed : o.manual);
    if (audited) {
      await recordAudit(tx, {
        by: o.by, action: "domain.verify", target: { type: "domain", id: row.id }, organisationId: theApp.organisationId, projectId: proj.id, ip: o.ip ?? null,
        detail: { hostname: row.hostname, app: theApp.slug, project: proj.slug, found: check.found, ...(o.manual ? {} : { automatic: true }) },
      });
    }
    return { updated: changed, audited };
  });
  if (!updated) return { row, check, targets }; // removed while the check ran
  if (check.passed) {
    // After the row: if Caddy cannot be reached the domain stays verified, and the next check (or verifying again) adds the route.
    if (audited) await refreshProtection(d.db, proj.id, d.log); // a domain of a project protected in full is protected from its first request (Q-27)
    await (d.sync ?? ((appId) => syncDomainRoutes(d.db, { adminUrl: d.config.caddyAdminUrl }, { appId })))(theApp.id);
  }
  return { row: updated, check, targets };
}

/** The owner of an organisation, whom the audit trail names for what the server does by itself. */
async function ownerOf(db: Db, organisationId: string): Promise<string | null> {
  const [o] = await db.select({ id: user.id }).from(user).where(and(eq(user.organisationId, organisationId), eq(user.isOwner, true))).limit(1);
  return o?.id ?? null;
}

/**
 * One pass: checks the domains whose time has come (never checked first, then the longest waiting), `concurrency` at a time. Returns how many it checked. A domain that cannot be checked is
 * recorded as such and the pass goes on. `holdsLease` is asked before each domain (it renews the lease): when it says no the pass stops, and the domains left wait for whoever holds it.
 */
export async function checkDueDomains(d: DomainCheckDeps, concurrency = CHECK_CONCURRENCY, holdsLease: () => Promise<boolean> = async () => true): Promise<number> {
  const now = d.clock();
  const rows = await d.db.select({ row: domain, theApp: app, proj: { id: project.id, slug: project.slug } }).from(domain)
    .innerJoin(app, eq(app.id, domain.appId)).innerJoin(project, eq(project.id, app.projectId))
    .where(dueNow(now)).orderBy(sql`${domain.lastCheckedAt} asc nulls first`, asc(domain.createdAt)).limit(MAX_PER_PASS);
  const owners = new Map<string, string | null>();
  let next = 0;
  let checked = 0;
  let lost = false;
  const worker = async () => {
    while (!lost && next < rows.length) {
      if (!(await holdsLease())) { lost = true; break; }
      const subject = rows[next++]!;
      const { row, theApp } = subject;
      try {
        if (!owners.has(theApp.organisationId)) owners.set(theApp.organisationId, await ownerOf(d.db, theApp.organisationId));
        const owner = owners.get(theApp.organisationId);
        if (!owner) throw new Error("the organisation has no owner to name in the audit trail");
        await runDomainCheck(d, subject, { by: serverOrigin(theApp.organisationId, owner), manual: false });
      } catch (e) {
        if (d.log) logError(d.log, e, "A domain could not be checked; it is tried again at its next time.", { domainId: row.id });
        // Recorded, so it is not tried again every few seconds; no state changes.
        await d.db.update(domain).set({ lastCheckedAt: now, lastCheckPassed: false, lastCheckFound: [], lastCheckMessage: `The check could not run: ${e instanceof Error ? e.message : "unknown error"}` })
          .where(eq(domain.id, row.id)).catch((e2: unknown) => { if (d.log) logError(d.log, e2, "A domain's failed check could not be recorded.", { domainId: row.id }); });
      }
      checked++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
  return checked;
}

export interface DomainCheckerOptions extends DomainCheckDeps {
  /** Names this process in the lease. */
  holder: string;
  tickMs?: number;
  concurrency?: number;
  /** No timer: the caller runs `tick()` itself (tests). */
  manual?: boolean;
}

export function startDomainChecker(o: DomainCheckerOptions): { tick(): Promise<void>; stop(): Promise<void> } {
  let running: Promise<void> | null = null;
  async function pass(): Promise<void> {
    const holdsLease = async () => (await takeLease(o.db, o.holder, o.clock(), LEASE)) !== "no"; // takes it, or renews it for another 30 seconds
    if (!(await holdsLease())) return;
    await checkDueDomains(o, o.concurrency, holdsLease);
  }
  const tick = (): Promise<void> => {
    if (running) return running; // the previous pass is still going: passes never overlap
    running = pass().catch((e: unknown) => { if (o.log) logError(o.log, e, "The domain checker could not run its pass; it tries again.", {}); }).finally(() => { running = null; });
    return running;
  };
  const stopped = new AbortController();
  const loop = o.manual ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      await tick();
      await sleep(o.tickMs ?? CHECK_TICK_MS, stopped.signal);
    }
  })();
  return { tick, stop: async () => { stopped.abort(); await loop; await running; } };
}

