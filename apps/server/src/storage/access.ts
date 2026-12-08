import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { StorageProject } from "@onenomad/schema/entities/service";
import { idPrefixes, isId } from "@onenomad/schema/ids";
import { access } from "@onenomad/schema/routes/define";
import { decide, denialToError, filterVisibleProjectIds, loadMemberProjectIds, loadMemberRole, visibleProjects, type Principal, type RouteAction, type Target } from "../auth/authorize.ts";
import type { DbOrTx } from "../db/client.ts";
import { app as appTable } from "../db/schema.ts";
import { validationFailed } from "../http/errors.ts";
import type { Deps } from "../http/deps.ts";
import { findApp, findProject, type AppRow, type ProjectRow } from "../projects/lookup.ts";

// Databases and buckets belong to the account (task 8.3). Who may reach one follows the projects it is connected to (through an app attached to it):
// the owner reaches every store; anyone else reaches a store connected to a project they are in. A project's own route (`/v1/projects/{project}/services/...`)
// narrows that to the store being connected to that project. This file is the one place those rules are written.

/** Secret values (a connection's password, a bucket's access keys) are for whoever may hold `secrets:read`: asked as that scope on a route that exists. */
export const secretsAccess = { operationId: "envList", access: access.scope("secrets:read") } as const;

/** What a store handler needs of its context: the route's params, and the shell's authorisation. */
export interface StoreCtx { params: object; principal: Principal | null; deps: Deps; authorize(target: Target): Promise<Principal> }

/** Who asks, and from where: a project's route (`proj` is the project in the path) or the account's (`proj` is null). */
export interface Asker { principal: Principal; proj: ProjectRow | null }

const notFound = () => new ApiException(apiError("not_found"));

/** Authorises the caller for the route's own address: the project in its path, or the organisation. The role the route names applies to the project. */
export async function openScope(ctx: StoreCtx): Promise<Asker> {
  const organisationId = ctx.principal!.organisationId;
  const ref = (ctx.params as { project?: string }).project;
  if (ref === undefined) return { principal: await ctx.authorize({ organisationId, projectId: null }), proj: null };
  const proj = await findProject(ctx.deps.db, organisationId, ref);
  return { principal: await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id }), proj };
}

/** The projects of `connected` the caller may see: null for the owner of an unlimited sign-in (all of them). */
export async function seenProjects(db: DbOrTx, principal: Principal): Promise<Set<string> | null> {
  if (principal.isOwner && !(principal.kind === "token" && principal.projectIds)) return null;
  return new Set((await visibleProjects(db, principal)).map((p) => p.id));
}

/**
 * Whether the caller may reach a store connected to `connected` at all, and through which projects: null for the owner of an unlimited sign-in (any store,
 * however connected), else the connected projects the caller may see: an owner's token limited to some projects reaches only the stores of those. A store
 * with none of them is `not_found`, as one in another organisation is.
 */
export async function reach(db: DbOrTx, { principal, proj }: Asker, connected: readonly string[]): Promise<string[] | null> {
  if (principal.isOwner && !(principal.kind === "token" && principal.projectIds)) return null;
  const visible = proj ? connected.filter((id) => id === proj.id) : filterVisibleProjectIds(principal, connected, await loadMemberProjectIds(db, principal));
  if (visible.length === 0) throw notFound();
  return visible;
}

/**
 * On an account route, a role the route itself cannot check (there is no project in its path): the caller needs it on one of the store's projects, as
 * the project route of the same act would ask. `via` is that project route. The owner is not asked.
 */
export async function needOnConnected(db: DbOrTx, principal: Principal, via: RouteAction, visible: string[] | null): Promise<void> {
  if (!visible) return;
  let refused: ApiException | undefined;
  for (const projectId of visible) {
    const d = decide(principal, via, { organisationId: principal.organisationId, projectId }, await loadMemberRole(db, principal, projectId));
    if (d.ok) return;
    refused ??= new ApiException(denialToError(d.denial));
  }
  throw refused!;
}

/** Whether the caller may read the store's secrets: the owner, a project admin (or a token with `secrets:read`) of the project asked from, or of a connected one. */
export async function mayReadSecrets(db: DbOrTx, { principal, proj }: Asker, visible: string[] | null): Promise<boolean> {
  const candidates: (string | null)[] = proj ? [proj.id] : (visible ?? [null]);
  for (const projectId of candidates) {
    const role = projectId && !principal.isOwner ? await loadMemberRole(db, principal, projectId) : null;
    if (decide(principal, secretsAccess, { organisationId: principal.organisationId, projectId }, role).ok) return true;
  }
  return false;
}

/**
 * Connecting a store to an app of `proj`: free when `proj` is already one of the store's projects (the app gains no reach); else the app would receive the
 * store's credentials from a project that may not be the caller's to read, so they must be allowed its secrets on a project it is connected to.
 */
export async function needSecretsToConnect(db: DbOrTx, principal: Principal, proj: ProjectRow, visible: string[] | null): Promise<void> {
  if (!visible || visible.includes(proj.id) || (await mayReadSecrets(db, { principal, proj: null }, visible))) return;
  throw new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }, { message: "Only a project admin of a project this is connected to can connect it to another project.", hint: "Ask an admin of that project." }));
}

/** The projects an attachment list shows, once each, by slug. */
export function projectsOf(attachments: readonly { projectId: string; project: string; projectName: string }[]): StorageProject[] {
  const seen = new Map<string, StorageProject>();
  for (const a of attachments) seen.set(a.projectId, { id: a.projectId as StorageProject["id"], slug: a.project, name: a.projectName });
  return [...seen.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1));
}

/**
 * The app a connect or disconnect is about, and the authorisation for it. On a project's route the project is in the path; on an account route it is
 * named (`projectRef`), or left out when `appRef` is an app id. Authorised against the app's own project: that is where the developer role is needed.
 */
export async function openApp(ctx: StoreCtx, appRef: string, projectRef: string | undefined): Promise<{ principal: Principal; proj: ProjectRow; theApp: AppRow }> {
  const { db } = ctx.deps;
  const organisationId = ctx.principal!.organisationId;
  const named = (ctx.params as { project?: string }).project ?? projectRef;
  let proj: ProjectRow;
  let theApp: AppRow;
  if (named !== undefined) {
    proj = await findProject(db, organisationId, named);
    theApp = await findApp(db, proj, appRef);
  } else {
    if (!isId(appRef, idPrefixes.app)) throw validationFailed([{ in: "body", path: "project", message: "Name the app's project, or give the app by its id (app_...)." }]);
    const [found] = await db.select().from(appTable).where(and(eq(appTable.id, appRef), eq(appTable.organisationId, organisationId)));
    if (!found) throw notFound();
    theApp = found;
    proj = await findProject(db, organisationId, found.projectId);
  }
  return { principal: await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id }), proj, theApp };
}
