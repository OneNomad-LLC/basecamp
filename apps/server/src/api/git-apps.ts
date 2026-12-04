import { and, eq, like } from "drizzle-orm";
import { buildSettingsSchema } from "@onenomad/schema/entities/app";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { loadActorLabels } from "../auth/actors.ts";
import { app, environment, server } from "../db/schema.ts";
import { alreadyLive, deployFromGit, findRepository, planGitDeploy, queueGitDeployment, resolveCommit, type GithubSource } from "../github/source.ts";
import type { Registrar } from "../http/handle.ts";
import { toApp, findProject, findProjectAndApp } from "../projects/lookup.ts";
import { freeSlug, isUniqueViolation, slugConflict, slugify } from "../projects/slug.ts";
import { toDeployment } from "./deployments.ts";

// Apps whose source is a GitHub repository (task 2.8): import one, and sync it. Both deploy through `deployFromGit` (github/source.ts).

const short = (sha: string) => sha.slice(0, 7);

export default (handle: Registrar) => {
  handle(routes.appsImport, async (ctx) => {
    const { db, clock } = ctx.deps;
    const orgId = ctx.principal!.organisationId;
    const proj = await findProject(db, orgId, ctx.params.project);
    const principal = await ctx.authorize({ organisationId: proj.organisationId, projectId: proj.id });
    const body = ctx.body;

    const [srv] = await db.select().from(server).where(eq(server.organisationId, proj.organisationId)).limit(1);
    if (!srv) {
      throw new ApiException(apiError("conflict", { reason: "no_server" }, {
        message: "This organisation has no server to run the app on.",
        hint: "Finish the server setup first, then import the repository again.",
      }));
    }
    const repo = await findRepository(ctx.deps, orgId, body.repository);
    const branch = body.branch ?? repo.defaultBranch;
    const source: GithubSource = { type: "github", repo: repo.fullName, branch, repositoryId: repo.id, installationId: repo.installationId };
    const name = body.name ?? repo.fullName.split("/")[1]!;
    const base = slugify(name, "app");
    const taken = new Set((await db.select({ slug: app.slug }).from(app).where(and(eq(app.projectId, proj.id), like(app.slug, `${base}%`)))).map((r) => r.slug));
    const slug = freeSlug(base, taken);
    // GitHub is asked before anything is written: a branch that does not exist, or a repository that is gone, leaves no app behind.
    const commit = await resolveCommit(ctx.deps, orgId, source, branch);
    const buildSettings = buildSettingsSchema.parse(body.rootDirectory === undefined ? {} : { rootDirectory: body.rootDirectory });

    if (ctx.dryRun) {
      return ctx.plan({
        summary: `Would create the app "${name}" in ${proj.slug} from ${repo.fullName} (${branch}) and deploy commit ${short(commit.sha)}.`,
        wouldDo: [
          { action: "create app", target: `${proj.slug}/${slug}`, detail: { name, slug, source, rootDirectory: buildSettings.rootDirectory } },
          { action: "create environment", target: `${proj.slug}/${slug}`, detail: { kind: "production", branch } },
          { action: "fetch the commit from GitHub and build it", target: `${proj.slug}/${slug}`, detail: { sha: commit.sha, message: commit.message, author: commit.author } },
        ],
      });
    }

    const id = newId(idPrefixes.app);
    try {
      const made = await db.transaction(async (tx) => {
        const [row] = await tx.insert(app).values({
          id, organisationId: proj.organisationId, projectId: proj.id, serverId: srv.id, name, slug, source, buildSettings,
          ...(body.port === undefined ? {} : { port: body.port }), ...(body.healthCheckPath === undefined ? {} : { healthCheckPath: body.healthCheckPath }),
          createdAt: clock(),
        }).returning();
        const [env] = await tx.insert(environment).values({ id: newId(idPrefixes.environment), organisationId: proj.organisationId, appId: id, kind: "production", branch, createdAt: clock() }).returning();
        await recordAudit(tx, { by: principal, action: routeAuditAction.appsCreate!, target: { type: "app", id }, organisationId: proj.organisationId, projectId: proj.id, detail: { name, slug, project: proj.slug, repository: repo.fullName, branch }, ip: ctx.ip });
        const dep = await queueGitDeployment(tx, { app: row!, project: proj, environment: env!, source, commit, by: principal, ip: ctx.ip, now: clock() });
        return { row: row!, dep };
      });
      return { app: toApp(made.row), deployment: toDeployment(made.dep, { url: null, logs: false, environmentKind: "production", actors: await loadActorLabels(db, [made.dep]) }) };
    } catch (e) {
      if (isUniqueViolation(e)) throw slugConflict("app", slug);
      throw e;
    }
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
