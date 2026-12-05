import { and, eq, like } from "drizzle-orm";
import { buildSettingsSchema, type ImportAppInput } from "@onenomad/schema/entities/app";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { newProjectProtection, refreshProtection } from "../protection/refresh.ts";
import { actorOf, loadActorLabels } from "../auth/actors.ts";
import type { Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import { app, envVar, environment, project, projectMember, server } from "../db/schema.ts";
import { alreadyLive, deployFromGit, findRepository, planGitDeploy, queueGitDeployment, resolveCommit, type GithubSource } from "../github/source.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import { toApp, toProject, findProject, findProjectAndApp, type ProjectRow } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { toDeployment } from "./deployments.ts";

// Apps whose source is a GitHub repository (tasks 2.8 and 2.14): import one (into a project that exists, or into a new one made in the same call), and sync it.
// Both deploy through `deployFromGit` (github/source.ts). An import writes the project (when new), the app, its production environment, its variables and the
// first queued deployment in ONE transaction, and the build reads the variables when it starts: so the first build always sees them.

const short = (sha: string) => sha.slice(0, 7);

type ImportCtx = Ctx<typeof routes.appsImport> | Ctx<typeof routes.projectsImport>;

/** Everything an import decides before it writes anything: what a dry run lists and what the transaction then does. */
async function prepareImport(ctx: ImportCtx, existing: ProjectRow | null, projectName: string | undefined) {
  const { db } = ctx.deps;
  const orgId = ctx.principal!.organisationId;
  const body: ImportAppInput = ctx.body;

  const [srv] = await db.select().from(server).where(eq(server.organisationId, orgId)).limit(1);
  if (!srv) {
    throw new ApiException(apiError("conflict", { reason: "no_server" }, {
      message: "This organisation has no server to run the app on.",
      hint: "Finish the server setup first, then import the repository again.",
    }));
  }
  const repo = await findRepository(ctx.deps, orgId, body.repository);
  const branch = body.branch ?? repo.defaultBranch;
  const source: GithubSource = { type: "github", repo: repo.fullName, branch, repositoryId: repo.id, installationId: repo.installationId };
  const name = body.name ?? repo.name;

  let newProject: { name: string; slug: string } | null = null;
  if (!existing) {
    const projectBase = slugify(projectName ?? repo.name, "project");
    const taken = new Set((await db.select({ slug: project.slug }).from(project).where(and(eq(project.organisationId, orgId), like(project.slug, `${projectBase}%`)))).map((r) => r.slug));
    newProject = { name: projectName ?? repo.name, slug: freeSlug(projectBase, taken) };
  }
  const base = slugify(name, "app");
  const takenApps = existing
    ? new Set((await db.select({ slug: app.slug }).from(app).where(and(eq(app.projectId, existing.id), like(app.slug, `${base}%`)))).map((r) => r.slug))
    : new Set<string>();
  const slug = freeSlug(base, takenApps);
  // GitHub is asked before anything is written: a branch that does not exist, or a repository that is gone, leaves nothing behind.
  const commit = await resolveCommit(ctx.deps, orgId, source, branch);
  const settings = body.buildSettings ?? {};
  const buildSettings = buildSettingsSchema.parse({
    ...(settings.rootDirectory ?? body.rootDirectory ? { rootDirectory: settings.rootDirectory ?? body.rootDirectory } : {}),
    ...(settings.installCommand !== undefined && { installCommand: settings.installCommand }),
    ...(settings.buildCommand !== undefined && { buildCommand: settings.buildCommand }),
    ...(settings.startCommand !== undefined && { startCommand: settings.startCommand }),
  });
  // One row per variable and kind.
  const vars = (body.env ?? []).flatMap((v) => v.target.map((kind) => ({ kind, key: v.key, value: v.value, secret: v.secret })));
  return { orgId, srv, repo, branch, source, name, slug, commit, buildSettings, newProject, vars, body };
}

type Prepared = Awaited<ReturnType<typeof prepareImport>>;

const where = (p: Prepared, proj: { slug: string }) => `${proj.slug}/${p.slug}`;

function describeImport(p: Prepared, proj: { slug: string }): { summary: string; wouldDo: DryRunPlan["wouldDo"]; warnings: string[] } {
  const target = where(p, proj);
  return {
    summary: `Would ${p.newProject ? `create the project "${p.newProject.name}" and ` : ""}create the app "${p.name}" in ${proj.slug} from ${p.repo.fullName} (${p.branch}) and deploy commit ${short(p.commit.sha)}.`,
    wouldDo: [
      ...(p.newProject ? [
        { action: "create project", target: p.newProject.slug, detail: { name: p.newProject.name, slug: p.newProject.slug } },
        { action: "add project admin", target: "you" },
      ] : []),
      { action: "create app", target, detail: { name: p.name, slug: p.slug, source: p.source, ...p.buildSettings } },
      { action: "create environment", target, detail: { kind: "production", branch: p.branch } },
      // Names and kinds only: never a value.
      ...p.vars.map((v) => ({ action: "create variable", target: `${target} ${v.kind} ${v.key}`, detail: { visibility: v.secret ? "secret" : "plain" } })),
      { action: "fetch the commit from GitHub and build it", target, detail: { sha: p.commit.sha, message: p.commit.message, author: p.commit.author } },
    ],
    warnings: p.vars.length ? ["The variables are set before the first build is queued, so the first build uses them."] : [],
  };
}

async function createImport(ctx: ImportCtx, principal: Principal, existing: ProjectRow | null, p: Prepared, port: { port?: number; healthCheckPath?: string }) {
  const { db, clock, key } = ctx.deps;
  const orgId = p.orgId;
  const id = newId(idPrefixes.app);
  const actor = actorOf(principal);
  try {
    const made = await db.transaction(async (tx) => {
      let proj = existing;
      if (!proj) {
        const [created] = await tx.insert(project).values({ id: newId(idPrefixes.project), organisationId: orgId, name: p.newProject!.name, slug: p.newProject!.slug, ...newProjectProtection(), createdAt: clock() }).returning();
        proj = created!;
        await tx.insert(projectMember).values({ organisationId: orgId, projectId: proj.id, userId: principal.userId, role: "admin" });
        await recordAudit(tx, { by: principal, action: routeAuditAction.projectsCreate, target: { type: "project", id: proj.id }, organisationId: orgId, projectId: proj.id, detail: { name: proj.name, slug: proj.slug, import: p.repo.fullName }, ip: ctx.ip });
      }
      const [row] = await tx.insert(app).values({
        id, organisationId: orgId, projectId: proj.id, serverId: p.srv.id, name: p.name, slug: p.slug, source: p.source, buildSettings: p.buildSettings,
        ...(port.port === undefined ? {} : { port: port.port }), ...(port.healthCheckPath === undefined ? {} : { healthCheckPath: port.healthCheckPath }),
        createdAt: clock(),
      }).returning();
      const [env] = await tx.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: orgId, appId: id, kind: "production", branch: p.branch, createdAt: clock() }).returning();
      await recordAudit(tx, { by: principal, action: routeAuditAction.appsCreate!, target: { type: "app", id }, organisationId: orgId, projectId: proj.id, detail: { name: p.name, slug: p.slug, project: proj.slug, repository: p.repo.fullName, branch: p.branch }, ip: ctx.ip });

      if (p.vars.length) {
        const now = clock();
        await tx.insert(envVar).values(p.vars.map((v) => ({
          id: newId(idPrefixes.envVar), organisationId: orgId, appId: id, kind: v.kind, key: v.key, value: v.secret ? encrypt(v.value, key) : v.value, secret: v.secret, createdAt: now, updatedAt: now, ...actor,
        })));
        // The names and kinds only: the audit detail never holds a value.
        for (const kind of new Set<EnvironmentKind>(p.vars.map((v) => v.kind))) {
          await recordAudit(tx, {
            by: principal, action: routeAuditAction.envSet!, target: { type: "app", id }, organisationId: orgId, projectId: proj.id, ip: ctx.ip,
            detail: { kind, app: p.slug, project: proj.slug, changes: p.vars.filter((v) => v.kind === kind).map((v) => ({ name: v.key, change: "created", visibility: v.secret ? "secret" : "plain" })) },
          });
        }
      }
      const dep = await queueGitDeployment(tx, { app: row!, project: proj, environment: env!, source: p.source, commit: p.commit, by: principal, ip: ctx.ip, now: clock() });
      return { project: proj, row: row!, dep };
    });
    await refreshProtection(db, made.project.id, ctx.deps.log); // the new app's addresses are protected from their first request (Q-27)
    return made;
  } catch (e) {
    if (isUniqueViolation(e)) throw slugConflict(existing ? "app" : "project", existing ? p.slug : p.newProject!.slug);
    throw e;
  }
}

export default (handle: Registrar) => {
  const answer = async (ctx: ImportCtx, made: Awaited<ReturnType<typeof createImport>>) => ({
    app: toApp(made.row),
    deployment: toDeployment(made.dep, { url: null, logs: false, environmentKind: "production", actors: await loadActorLabels(ctx.deps.db, [made.dep]) }),
  });

  handle(routes.appsImport, async (ctx) => {
    const { db } = ctx.deps;
    const proj = await findProject(db, ctx.principal!.organisationId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    const p = await prepareImport(ctx, proj, undefined);
    if (ctx.dryRun) return ctx.plan(describeImport(p, proj));
    return answer(ctx, await createImport(ctx, principal, proj, p, ctx.body));
  });

  // The shell has already authorised this one (it has no path parameters): the owner, or a token with the deploy scope and no project list, as for projectsCreate.
  handle(routes.projectsImport, async (ctx) => {
    const p = await prepareImport(ctx, null, ctx.body.projectName);
    if (ctx.dryRun) return ctx.plan(describeImport(p, p.newProject!));
    const made = await createImport(ctx, ctx.principal!, null, p, ctx.body);
    return { project: toProject(made.project), ...(await answer(ctx, made)) };
  });

  handle(routes.appsSync, async (ctx) => {
    const { db } = ctx.deps;
    const { project: proj, app: theApp } = await findProjectAndApp(db, ctx.principal!.organisationId, ctx.params.project, ctx.params.app);
    const principal = await ctx.authorize({ organisationId: theApp.organisationId, projectId: proj.id });
    const [env] = await db.select().from(environment).where(and(eq(environment.appId, theApp.id), eq(environment.kind, "production")));
    if (!env) {
      throw new ApiException(apiError("conflict", { reason: "no_environment", environment: "production" }, {
        message: "This app has no production environment.",
        hint: "This should not happen. Import the repository again, or contact the server owner.",
      }));
    }
    const input = { app: theApp, project: proj, environment: env };

    if (ctx.dryRun) {
      const plan = await planGitDeploy(ctx.deps, input);
      if (plan.alreadyLive && !ctx.body.force) throw alreadyLive(plan, theApp.slug);
      return ctx.plan({
        summary: `Would deploy commit ${short(plan.commit.sha)} of ${plan.source.repo} (${plan.ref}) to ${proj.slug}/${theApp.slug}.`,
        wouldDo: [{ action: "fetch the commit from GitHub and build it", target: `${proj.slug}/${theApp.slug}`, detail: { sha: plan.commit.sha, message: plan.commit.message, author: plan.commit.author } }],
        warnings: plan.alreadyLive ? ["This commit is already live; it is deployed again because of force."] : [],
      });
    }

    const { deployment: row } = await deployFromGit(ctx.deps, { ...input, by: principal, ip: ctx.ip, unlessLive: !ctx.body.force });
    return toDeployment(row, { url: null, logs: false, environmentKind: env.kind, actors: await loadActorLabels(db, [row]) });
  });
};
