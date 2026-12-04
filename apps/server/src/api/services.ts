import { and, asc, eq, or } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { serviceAttachNote, serviceLimits, servicePublicWarning, type Service, type ServiceAttachment } from "@onenomad/schema/entities/service";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { access } from "@onenomad/schema/routes/define";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { decide, loadMemberRole, type Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import { envVar, service, serviceAttachment } from "../db/schema.ts";
import { freeHostPort } from "../docker/services.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { enqueue } from "../jobs/queue.ts";
import { findApp, findProject } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { readCredentials } from "../services/env.ts";
import { kinds } from "../services/kinds.ts";
import { PROVISION_JOB_TYPE } from "../services/provision.job.ts";
import { connectionOf, removeServiceOutsideDatabase, toServices, type ServiceRow } from "../services/view.ts";

type ServiceRoute = typeof routes[keyof typeof routes & `services${string}`];

// Secret values (the connection's password) are for whoever may hold `secrets:read`: the owner, a project admin, or a token with that scope. Asked as that
// scope on a route that exists, so the scope's role floor and the token's own limits are the ones authorize.ts already has (as the env routes do).
const secretsAccess = { operationId: "envList", access: access.scope("secrets:read") } as const;

/** A service being set up or recreated. After this long a `creating` that nothing finished (the server stopped mid-job) may be acted on again. */
const BUSY_MS = 5 * 60_000;
const busy = (r: ServiceRow, now: Date): boolean => r.status === "creating" && now.getTime() - r.updatedAt.getTime() < BUSY_MS;
const busyError = (r: ServiceRow) => new ApiException(apiError("conflict", { reason: "service_busy", status: r.status }, {
  message: `The service ${r.slug} is still being set up or changed.`,
  hint: "Wait until its status is running (or failed), then try again.",
}));

const actorOf = (p: Principal) => ({ actorType: p.kind === "token" ? "token" as const : "user" as const, actorUserId: p.userId, actorTokenId: p.kind === "token" ? p.tokenId : null });

/** The project and the caller. Authorises before anything is read or written. */
async function open(ctx: Ctx<ServiceRoute>) {
  const proj = await findProject(ctx.deps.db, ctx.principal!.organisationId, ctx.params.project);
  const target = { organisationId: proj.organisationId, projectId: proj.id };
  const principal = await ctx.authorize(target);
  return { proj, principal, target };
}

async function findService(ctx: Ctx<ServiceRoute>, projectId: string): Promise<ServiceRow> {
  const ref = (ctx.params as { service: string }).service;
  const [row] = await ctx.deps.db.select().from(service).where(and(eq(service.projectId, projectId), or(eq(service.id, ref), eq(service.slug, ref))));
  if (!row) throw new ApiException(apiError("not_found"));
  return row;
}

export default (handle: Registrar) => {
  const one = async (ctx: Ctx<ServiceRoute>, row: ServiceRow): Promise<Service> => (await toServices(ctx.deps.db, [row]))[0]!;

  handle(routes.servicesList, async (ctx) => {
    const { proj } = await open(ctx);
    return { items: await toServices(ctx.deps.db, await ctx.deps.db.select().from(service).where(eq(service.projectId, proj.id)).orderBy(asc(service.name), asc(service.id))) };
  });

  handle(routes.servicesGet, async (ctx) => {
    const { db, key, config } = ctx.deps;
    const { proj, principal, target } = await open(ctx);
    const row = await findService(ctx, proj.id);
    const role = principal.isOwner ? null : await loadMemberRole(db, principal, proj.id);
    const connection = decide(principal, secretsAccess, target, role).ok ? connectionOf(row, readCredentials(row.credentials, key), new URL(config.publicBaseUrl).hostname) : null;
    return { ...(await one(ctx, row)), connection };
  });

  handle(routes.servicesCreate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const { kind: kindName, name } = ctx.body;
    const kind = kinds[kindName]!;
    const memoryMb = ctx.body.memoryMb ?? kind.defaultMemoryMb;
    const version = ctx.body.version ?? kind.defaultVersion;
    if (!kind.versions.includes(version)) {
      throw validationFailed([{ in: "body", path: "version", message: `${kindName} comes in ${kind.versions.join(", ")}: ${version} is not offered.` }]);
    }
    const existing = await db.select({ slug: service.slug }).from(service).where(eq(service.projectId, proj.id));
    if (existing.length >= serviceLimits.perProject) {
      throw new ApiException(apiError("conflict", { reason: "too_many_services", limit: serviceLimits.perProject }, {
        message: `This project already has ${serviceLimits.perProject} data services, the most it may have.`,
        hint: "Delete one you no longer use, then create this one.",
      }));
    }
    const slug = freeSlug(slugify(name, kindName), new Set(existing.map((s) => s.slug)));
    const where = `${proj.slug}/${slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the ${kindName} ${version} service ${where}.`,
        wouldDo: [
          { action: "create service", target: where, detail: { kind: kindName, version, memoryMb } },
          { action: "create volume and private network", target: where },
          { action: "start container", target: where, detail: { published: false } },
        ],
        warnings: ["It is created in the background: it is `creating` for a few seconds, then `running`.", "Nothing uses it until it is attached to an app, and the app is deployed again."],
      });
    }
    const now = clock();
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(service).values({
        id: newId(idPrefixes.service), organisationId: proj.organisationId, projectId: proj.id, kind: kindName, name, slug, version, memoryMb,
        credentials: encrypt(JSON.stringify(kind.newCredentials()), key), createdAt: now, updatedAt: now, ...actorOf(principal),
      }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesCreate!, target: { type: "service", id: created!.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name, slug, kind: kindName, version, memoryMb, project: proj.slug } });
      await enqueue(tx, { organisationId: proj.organisationId, type: PROVISION_JOB_TYPE, payload: { serviceId: created!.id } });
      return created!;
    }).catch((e: unknown) => { throw isUniqueViolation(e) ? slugConflict("service", slug) : e; });
    return one(ctx, row);
  });

  /** Update, restart and public access are the same act: change the row, set `creating`, queue the job that makes the container match. */
  async function recreate(
    ctx: Ctx<ServiceRoute>, action: "servicesUpdate" | "servicesRestart" | "servicesPublicAccess",
    change: () => Promise<Partial<typeof service.$inferInsert>> | Partial<typeof service.$inferInsert>,
    detail: Record<string, unknown>, plan: { summary: string; acts: string[]; warnings: string[] },
  ) {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findService(ctx, proj.id);
    if (row.status === "deleting" || busy(row, clock())) throw busyError(row);
    const where = `${proj.slug}/${row.slug}`;
    if (ctx.dryRun) return { plan: ctx.plan({ summary: plan.summary, wouldDo: plan.acts.map((a) => ({ action: a, target: where })), warnings: [...plan.warnings, restartNote] }) };
    const set = await change();
    const changed = await db.transaction(async (tx) => {
      const [u] = await tx.update(service).set({ ...set, status: "creating", statusReason: null, updatedAt: clock(), ...actorOf(principal) })
        .where(and(eq(service.id, row.id), eq(service.updatedAt, row.updatedAt))).returning();
      if (!u) throw busyError(row); // another request changed it between the read and here
      await recordAudit(tx, { by: principal, action: routeAuditAction[action]!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, project: proj.slug, ...detail } });
      await enqueue(tx, { organisationId: proj.organisationId, type: PROVISION_JOB_TYPE, payload: { serviceId: row.id } });
      return u;
    });
    return { row: changed };
  }
  const restartNote = "The container is recreated on the same volume: the data stays, connections drop for a few seconds.";

  handle(routes.servicesUpdate, async (ctx) => {
    const { memoryMb } = ctx.body;
    const r = await recreate(ctx, "servicesUpdate", () => ({ memoryMb }), { memoryMb }, { summary: `Would change the memory limit to ${memoryMb} MiB and restart the service.`, acts: ["recreate container with the new limit"], warnings: [] });
    return "plan" in r ? r.plan : one(ctx, r.row);
  });

  handle(routes.servicesRestart, async (ctx) => {
    const r = await recreate(ctx, "servicesRestart", () => ({}), {}, { summary: "Would restart the service.", acts: ["recreate container"], warnings: [] });
    return "plan" in r ? r.plan : one(ctx, r.row);
  });

  handle(routes.servicesPublicAccess, async (ctx) => {
    const { enabled } = ctx.body;
    if (enabled) {
      const { proj } = await open(ctx);
      const row = await findService(ctx, proj.id);
      const why = kinds[row.kind]?.neverPublic;
      if (why) throw new ApiException(apiError("conflict", { reason: "never_public" }, { message: `${row.slug} cannot be made public: ${why}`, hint: "Connect from an app attached to it, which reaches it on the private network." }));
    }
    const r = await recreate(ctx, "servicesPublicAccess", async () => ({ publicAccess: enabled, publicPort: enabled ? await freeHostPort() : null }), { enabled }, {
      summary: enabled ? "Would publish the database's port on the server, TLS required." : "Would stop publishing the database's port.",
      acts: [enabled ? "publish port" : "unpublish port", "recreate container"], warnings: enabled ? [servicePublicWarning] : [],
    });
    if ("plan" in r) return r.plan;
    return { service: await one(ctx, r.row), warning: enabled ? servicePublicWarning : null };
  });

  handle(routes.servicesDelete, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findService(ctx, proj.id);
    if (busy(row, clock())) throw busyError(row);
    const [full] = await toServices(db, [row]);
    const where = `${proj.slug}/${row.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would delete the ${row.kind} service ${where} and all its data.`,
        wouldDo: [
          ...full!.attachments.map((a) => ({ action: "detach app", target: `${proj.slug}/${a.app}`, detail: { variable: a.variable } })),
          { action: "remove container", target: where },
          { action: "delete volume", target: where, detail: { loses: "every table and row in the database" } },
          { action: "remove private network", target: where },
        ],
        warnings: ["This cannot be undone: everything in the database is lost, and there is no backup of it unless one was made.", ...(full!.attachments.length ? [`The attached apps (${full!.attachments.map((a) => a.app).join(", ")}) lose their database at once; their ${full!.attachments.map((a) => a.variable).join(", ")} variable is gone from their next deploy.`] : [])],
      });
    }
    await removeServiceOutsideDatabase(db, row);
    await db.transaction(async (tx) => {
      await tx.delete(service).where(eq(service.id, row.id)); // its attachments go with it
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesDelete!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, kind: row.kind, project: proj.slug, apps: full!.attachments.map((a) => a.app) } });
    });
    return { id: row.id as Service["id"], deleted: true as const };
  });

  handle(routes.servicesAttach, async (ctx) => {
    const { db, clock } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findService(ctx, proj.id);
    const theApp = await findApp(db, proj, ctx.body.app);
    const variable = ctx.body.variable ?? kinds[row.kind]?.defaultVariable ?? "DATABASE_URL";
    const mine = await db.select().from(serviceAttachment).where(eq(serviceAttachment.appId, theApp.id));
    if (mine.some((a) => a.serviceId === row.id)) {
      throw new ApiException(apiError("conflict", { reason: "service_attached" }, { message: `${row.slug} is already attached to ${theApp.slug}.`, hint: "Detach it first to change the variable name." }));
    }
    if (mine.some((a) => a.variable === variable)) {
      throw new ApiException(apiError("conflict", { reason: "variable_taken", variable }, { message: `${theApp.slug} already gets a variable named ${variable} from another service.`, hint: "Choose another variable name with --as, or detach the other service." }));
    }
    const own = await db.select({ kind: envVar.kind }).from(envVar).where(and(eq(envVar.appId, theApp.id), eq(envVar.key, variable)));
    const shadow = own.length ? [`${theApp.slug} has a variable named ${variable} of its own (${own.map((o) => o.kind).join(", ")}): yours wins there, so the service's value is not used for ${own.length > 1 ? "them" : "it"}.`] : [];
    const where = `${proj.slug}/${row.slug} to ${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would attach ${where} as ${variable}.`,
        wouldDo: [{ action: "attach service", target: where, detail: { variable } }],
        warnings: [serviceAttachNote, "A preview of the app uses the same database as production.", ...shadow],
      });
    }
    await db.transaction(async (tx) => {
      await tx.insert(serviceAttachment).values({ serviceId: row.id, appId: theApp.id, organisationId: proj.organisationId, variable, createdAt: clock() });
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesAttach!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, app: theApp.slug, variable, project: proj.slug } });
    });
    const [view] = await toServices(db, [row]);
    return { service: view!, attachment: view!.attachments.find((a) => a.appId === theApp.id)!, appliesOnNextDeploy: true as const, note: [serviceAttachNote, ...shadow].join(" ") };
  });

  handle(routes.servicesDetach, async (ctx) => {
    const { db } = ctx.deps;
    const { proj, principal } = await open(ctx);
    const row = await findService(ctx, proj.id);
    const theApp = await findApp(db, proj, ctx.params.app);
    const [att] = await db.select().from(serviceAttachment).where(and(eq(serviceAttachment.serviceId, row.id), eq(serviceAttachment.appId, theApp.id)));
    if (!att) throw new ApiException(apiError("not_found"));
    const where = `${proj.slug}/${row.slug} from ${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would detach ${where}.`, wouldDo: [{ action: "detach service", target: where, detail: { variable: att.variable } }], warnings: [serviceAttachNote, "The data stays in the service."] });
    }
    await db.transaction(async (tx) => {
      await tx.delete(serviceAttachment).where(and(eq(serviceAttachment.serviceId, row.id), eq(serviceAttachment.appId, theApp.id)));
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesDetach!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, app: theApp.slug, variable: att.variable, project: proj.slug } });
    });
    return { id: row.id as Service["id"], appId: theApp.id as ServiceAttachment["appId"], detached: true as const, appliesOnNextDeploy: true as const, note: serviceAttachNote };
  });
};
