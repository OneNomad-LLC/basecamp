import { and, asc, eq, inArray, or } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { serviceAttachNote, serviceLimits, servicePublicWarning, type Service, type ServiceAttachment } from "@onenomad/schema/entities/service";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { actorOf } from "../auth/actors.ts";
import { encrypt } from "../crypto.ts";
import { app, envVar, service, serviceAttachment } from "../db/schema.ts";
import { freeHostPort } from "../docker/services.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { enqueue } from "../jobs/queue.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { readCredentials } from "../services/env.ts";
import { kinds } from "../services/kinds.ts";
import { PROVISION_JOB_TYPE } from "../services/provision.job.ts";
import { connectionOf, removeServiceOutsideDatabase, toServices, type ServiceRow } from "../services/view.ts";
import { mayReadSecrets, needSecretsToConnect, openApp, openScope, reach, seenProjects, type Asker, type StoreCtx } from "../storage/access.ts";

// Databases (Postgres, Valkey) belong to the account (task 8.3). Each handler here answers two routes: the project's (`/v1/projects/{project}/services/...`,
// as before) and the account's (`/v1/storage/services/...`). The project one shows and reaches the databases connected to that project; the account one,
// every database the caller may reach. Creating, changing and deleting are the owner's on both.

type ServiceRoute = typeof routes[keyof typeof routes & (`services${string}` | `storageServices${string}`)];

/** A service being set up or recreated. After this long a `creating` that nothing finished (the server stopped mid-job) may be acted on again. */
const BUSY_MS = 5 * 60_000;
const busy = (r: ServiceRow, now: Date): boolean => r.status === "creating" && now.getTime() - r.updatedAt.getTime() < BUSY_MS;
const busyError = (r: ServiceRow) => new ApiException(apiError("conflict", { reason: "service_busy", status: r.status }, {
  message: `The service ${r.slug} is still being set up or changed.`,
  hint: "Wait until its status is running (or failed), then try again.",
}));


/** The projects a service is connected to, by id. */
const projectsOfService = async (ctx: StoreCtx, serviceId: string): Promise<string[]> =>
  (await ctx.deps.db.selectDistinct({ id: app.projectId }).from(serviceAttachment).innerJoin(app, eq(app.id, serviceAttachment.appId)).where(eq(serviceAttachment.serviceId, serviceId))).map((r) => r.id);

/** The service the route names, if this caller may reach it (see storage/access.ts): the projects it is reached through, null for the owner. */
export async function findService(ctx: StoreCtx, asker: Asker): Promise<{ row: ServiceRow; visible: string[] | null }> {
  const ref = (ctx.params as { service: string }).service;
  const [row] = await ctx.deps.db.select().from(service).where(and(eq(service.organisationId, asker.principal.organisationId), or(eq(service.id, ref), eq(service.slug, ref))));
  if (!row) throw new ApiException(apiError("not_found"));
  return { row, visible: await reach(ctx.deps.db, asker, await projectsOfService(ctx, row.id)) };
}

export default (handle: Registrar) => {
  const one = async (ctx: Ctx<ServiceRoute>, asker: Asker, row: ServiceRow): Promise<Service> => (await toServices(ctx.deps.db, [row], await seenProjects(ctx.deps.db, asker.principal)))[0]!;
  const both = <A extends ServiceRoute, B extends ServiceRoute>(project: A, account: B, h: (ctx: Ctx<ServiceRoute>) => ReturnType<Parameters<Registrar>[1]>) => {
    handle(project, h as never);
    handle(account, h as never);
  };

  handle(routes.servicesList, async (ctx) => {
    const { db } = ctx.deps;
    const asker = await openScope(ctx);
    const connected = db.select({ id: serviceAttachment.serviceId }).from(serviceAttachment).innerJoin(app, eq(app.id, serviceAttachment.appId)).where(eq(app.projectId, asker.proj!.id));
    const rows = await db.select().from(service).where(inArray(service.id, connected)).orderBy(asc(service.name), asc(service.id));
    return { items: await toServices(db, rows, await seenProjects(db, asker.principal)) };
  });

  both(routes.servicesGet, routes.storageServicesGet, async (ctx) => {
    const { db, key, config } = ctx.deps;
    const asker = await openScope(ctx);
    const { row, visible } = await findService(ctx, asker);
    const connection = (await mayReadSecrets(db, asker, visible)) ? connectionOf(row, readCredentials(row.credentials, key), new URL(config.publicBaseUrl).hostname) : null;
    return { ...(await one(ctx, asker, row)), connection };
  });

  both(routes.servicesCreate, routes.storageServicesCreate, async (ctx) => {
    const { db, key, clock } = ctx.deps;
    const asker = await openScope(ctx);
    const { principal, proj } = asker;
    const { kind: kindName, name } = (ctx as Ctx<typeof routes.servicesCreate>).body;
    const body = (ctx as Ctx<typeof routes.servicesCreate>).body;
    const kind = kinds[kindName]!;
    const memoryMb = body.memoryMb ?? kind.defaultMemoryMb;
    const version = body.version ?? kind.defaultVersion;
    if (!kind.versions.includes(version)) {
      throw validationFailed([{ in: "body", path: "version", message: `${kindName} comes in ${kind.versions.join(", ")}: ${version} is not offered.` }]);
    }
    const extensions = body.extensions ?? [];
    const unknown = extensions.filter((e) => !kind.extensions?.includes(e));
    if (unknown.length > 0) {
      throw validationFailed([{ in: "body", path: "extensions", message: `${kindName} has no extension ${unknown.join(", ")}.${kind.extensions ? ` It offers ${kind.extensions.join(", ")}.` : ""}` }]);
    }
    const existing = await db.select({ slug: service.slug }).from(service).where(eq(service.organisationId, principal.organisationId));
    if (existing.length >= serviceLimits.perAccount) {
      throw new ApiException(apiError("conflict", { reason: "too_many_services", limit: serviceLimits.perAccount }, {
        message: `This account already has ${serviceLimits.perAccount} data services, the most it may have.`,
        hint: "Delete one you no longer use, then create this one.",
      }));
    }
    const slug = freeSlug(slugify(name, kindName), new Set(existing.map((s) => s.slug)));
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the ${kindName} ${version} service ${slug}.`,
        wouldDo: [
          { action: "create service", target: slug, detail: { kind: kindName, version, memoryMb, extensions } },
          { action: "create volume and private network", target: slug },
          { action: "start container", target: slug, detail: { published: false } },
        ],
        warnings: ["It is created in the background: it is `creating` for a few seconds, then `running`.", "Nothing uses it until it is connected to an app, and the app is deployed again."],
      });
    }
    const now = clock();
    const row = await db.transaction(async (tx) => {
      const [created] = await tx.insert(service).values({
        id: newId(idPrefixes.service), organisationId: principal.organisationId, kind: kindName, name, slug, version, memoryMb, extensions,
        credentials: encrypt(JSON.stringify(kind.newCredentials()), key), createdAt: now, updatedAt: now, ...actorOf(principal),
      }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesCreate!, target: { type: "service", id: created!.id }, organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail: { name, slug, kind: kindName, version, memoryMb, extensions, ...(proj && { project: proj.slug }) } });
      await enqueue(tx, { organisationId: principal.organisationId, type: PROVISION_JOB_TYPE, payload: { serviceId: created!.id } });
      return created!;
    }).catch((e: unknown) => { throw isUniqueViolation(e) ? slugConflict("service", slug) : e; });
    return one(ctx, asker, row);
  });

  /** Update, restart and public access are the same act: change the row, set `creating`, queue the job that makes the container match. */
  async function recreate(
    ctx: Ctx<ServiceRoute>, action: "servicesUpdate" | "servicesRestart" | "servicesPublicAccess",
    change: () => Promise<Partial<typeof service.$inferInsert>> | Partial<typeof service.$inferInsert>,
    detail: Record<string, unknown>, plan: { summary: string; acts: string[]; warnings: string[] },
  ) {
    const { db, clock } = ctx.deps;
    const asker = await openScope(ctx);
    const { principal, proj } = asker;
    const { row } = await findService(ctx, asker);
    if (row.status === "deleting" || busy(row, clock())) throw busyError(row);
    if (ctx.dryRun) return { plan: ctx.plan({ summary: plan.summary, wouldDo: plan.acts.map((a) => ({ action: a, target: row.slug })), warnings: [...plan.warnings, restartNote] }) };
    const set = await change();
    const changed = await db.transaction(async (tx) => {
      const [u] = await tx.update(service).set({ ...set, status: "creating", statusReason: null, updatedAt: clock(), ...actorOf(principal) })
        .where(and(eq(service.id, row.id), eq(service.updatedAt, row.updatedAt))).returning();
      if (!u) throw busyError(row); // another request changed it between the read and here
      await recordAudit(tx, { by: principal, action: routeAuditAction[action]!, target: { type: "service", id: row.id }, organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail: { name: row.name, slug: row.slug, ...(proj && { project: proj.slug }), ...detail } });
      await enqueue(tx, { organisationId: principal.organisationId, type: PROVISION_JOB_TYPE, payload: { serviceId: row.id } });
      return u;
    });
    return { row: changed, asker };
  }
  const restartNote = "The container is recreated on the same volume: the data stays, connections drop for a few seconds.";

  both(routes.servicesUpdate, routes.storageServicesUpdate, async (ctx) => {
    const { memoryMb } = (ctx as Ctx<typeof routes.servicesUpdate>).body;
    const r = await recreate(ctx, "servicesUpdate", () => ({ memoryMb }), { memoryMb }, { summary: `Would change the memory limit to ${memoryMb} MiB and restart the service.`, acts: ["recreate container with the new limit"], warnings: [] });
    return "plan" in r ? r.plan : one(ctx, r.asker, r.row);
  });

  both(routes.servicesRestart, routes.storageServicesRestart, async (ctx) => {
    const r = await recreate(ctx, "servicesRestart", () => ({}), {}, { summary: "Would restart the service.", acts: ["recreate container"], warnings: [] });
    return "plan" in r ? r.plan : one(ctx, r.asker, r.row);
  });

  both(routes.servicesPublicAccess, routes.storageServicesPublicAccess, async (ctx) => {
    const { enabled } = (ctx as Ctx<typeof routes.servicesPublicAccess>).body;
    if (enabled) {
      const asker = await openScope(ctx);
      const { row } = await findService(ctx, asker);
      const why = kinds[row.kind]?.neverPublic;
      if (why) throw new ApiException(apiError("conflict", { reason: "never_public" }, { message: `${row.slug} cannot be made public: ${why}`, hint: "Connect from an app attached to it, which reaches it on the private network." }));
    }
    const r = await recreate(ctx, "servicesPublicAccess", async () => ({ publicAccess: enabled, publicPort: enabled ? await freeHostPort() : null }), { enabled }, {
      summary: enabled ? "Would publish the database's port on the server, TLS required." : "Would stop publishing the database's port.",
      acts: [enabled ? "publish port" : "unpublish port", "recreate container"], warnings: enabled ? [servicePublicWarning] : [],
    });
    if ("plan" in r) return r.plan;
    return { service: await one(ctx, r.asker, r.row), warning: enabled ? servicePublicWarning : null };
  });

  both(routes.servicesDelete, routes.storageServicesDelete, async (ctx) => {
    const { db, clock } = ctx.deps;
    const asker = await openScope(ctx);
    const { principal, proj } = asker;
    const { row } = await findService(ctx, asker);
    if (busy(row, clock())) throw busyError(row);
    const [full] = await toServices(db, [row]);
    const apps = full!.attachments.map((a) => `${a.project}/${a.app}`);
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would delete the ${row.kind} service ${row.slug} and all its data.`,
        wouldDo: [
          ...full!.attachments.map((a) => ({ action: "detach app", target: `${a.project}/${a.app}`, detail: { variable: a.variable } })),
          { action: "remove container", target: row.slug },
          { action: "delete volume", target: row.slug, detail: { loses: "every table and row in the database" } },
          { action: "remove private network", target: row.slug },
        ],
        warnings: ["This cannot be undone: everything in the database is lost, and there is no backup of it unless one was made.", ...(apps.length ? [`The connected apps (${apps.join(", ")}) lose their database at once; their ${[...new Set(full!.attachments.map((a) => a.variable))].join(", ")} variable is gone from their next deploy.`] : [])],
      });
    }
    await removeServiceOutsideDatabase(db, row);
    await db.transaction(async (tx) => {
      await tx.delete(service).where(eq(service.id, row.id)); // its attachments go with it
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesDelete!, target: { type: "service", id: row.id }, organisationId: principal.organisationId, projectId: proj?.id ?? null, ip: ctx.ip, detail: { name: row.name, slug: row.slug, kind: row.kind, ...(proj && { project: proj.slug }), apps } });
    });
    return { id: row.id as Service["id"], deleted: true as const };
  });

  /** What a connection reaches: the environments named (both unless said) and whether its values are secrets (yes unless said). */
  const choices = (b: { environments?: ("production" | "preview")[] | undefined; sensitive?: boolean | undefined }) => ({
    inProduction: !b.environments || b.environments.includes("production"), inPreview: !b.environments || b.environments.includes("preview"), sensitive: b.sensitive ?? true,
  });

  // Connecting: the developer role on the app's project, and a database the caller already reaches (the owner: any; anyone else: one connected to a project
  // of theirs), or a developer of one project could take another project's connection string. So the first connection of a new database is the owner's.
  const attach = async (ctx: Ctx<ServiceRoute>) => {
    const { db, clock } = ctx.deps;
    const body = (ctx as Ctx<typeof routes.storageServicesAttach>).body;
    const { principal, proj, theApp } = await openApp(ctx, body.app, body.project);
    const { row, visible } = await findService(ctx, { principal, proj: null });
    await needSecretsToConnect(ctx.deps.db, principal, proj, visible);
    const variable = body.variable ?? kinds[row.kind]?.defaultVariable ?? "DATABASE_URL";
    const mine = await db.select().from(serviceAttachment).where(eq(serviceAttachment.appId, theApp.id));
    if (mine.some((a) => a.serviceId === row.id)) {
      throw new ApiException(apiError("conflict", { reason: "service_attached" }, { message: `${row.slug} is already attached to ${theApp.slug}.`, hint: "Detach it first to change the variable name." }));
    }
    if (mine.some((a) => a.variable === variable)) {
      throw new ApiException(apiError("conflict", { reason: "variable_taken", variable }, { message: `${theApp.slug} already gets a variable named ${variable} from another service.`, hint: "Choose another variable name with --as, or detach the other service." }));
    }
    const own = await db.select({ kind: envVar.kind }).from(envVar).where(and(eq(envVar.appId, theApp.id), eq(envVar.key, variable)));
    const shadow = own.length ? [`${theApp.slug} has a variable named ${variable} of its own (${own.map((o) => o.kind).join(", ")}): yours wins there, so the service's value is not used for ${own.length > 1 ? "them" : "it"}.`] : [];
    const where = `${row.slug} to ${proj.slug}/${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would attach ${where} as ${variable}.`,
        wouldDo: [{ action: "attach service", target: where, detail: { variable } }],
        warnings: [serviceAttachNote, "A preview of the app uses the same database as production.", ...shadow],
      });
    }
    await db.transaction(async (tx) => {
      await tx.insert(serviceAttachment).values({ serviceId: row.id, appId: theApp.id, organisationId: proj.organisationId, variable, ...choices(body), createdAt: clock() });
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesAttach!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, app: theApp.slug, variable, project: proj.slug } });
    });
    const [view] = await toServices(db, [row], await seenProjects(db, principal));
    return { service: view!, attachment: view!.attachments.find((a) => a.appId === theApp.id)!, appliesOnNextDeploy: true as const, note: [serviceAttachNote, ...shadow].join(" ") };
  };
  both(routes.servicesAttach, routes.storageServicesAttach, attach);

  const detach = async (ctx: Ctx<ServiceRoute>) => {
    const { db } = ctx.deps;
    const { app: appRef } = ctx.params as { app: string };
    const { principal, proj, theApp } = await openApp(ctx, appRef, (ctx.query as { project?: string }).project);
    const { row } = await findService(ctx, { principal, proj: null });
    const [att] = await db.select().from(serviceAttachment).where(and(eq(serviceAttachment.serviceId, row.id), eq(serviceAttachment.appId, theApp.id)));
    if (!att) throw new ApiException(apiError("not_found"));
    const where = `${row.slug} from ${proj.slug}/${theApp.slug}`;
    if (ctx.dryRun) {
      return ctx.plan({ summary: `Would detach ${where}.`, wouldDo: [{ action: "detach service", target: where, detail: { variable: att.variable } }], warnings: [serviceAttachNote, "The data stays in the service."] });
    }
    await db.transaction(async (tx) => {
      await tx.delete(serviceAttachment).where(and(eq(serviceAttachment.serviceId, row.id), eq(serviceAttachment.appId, theApp.id)));
      await recordAudit(tx, { by: principal, action: routeAuditAction.servicesDetach!, target: { type: "service", id: row.id }, organisationId: proj.organisationId, projectId: proj.id, ip: ctx.ip, detail: { name: row.name, slug: row.slug, app: theApp.slug, variable: att.variable, project: proj.slug } });
    });
    return { id: row.id as Service["id"], appId: theApp.id as ServiceAttachment["appId"], detached: true as const, appliesOnNextDeploy: true as const, note: serviceAttachNote };
  };
  both(routes.servicesDetach, routes.storageServicesDetach, detach);
};
