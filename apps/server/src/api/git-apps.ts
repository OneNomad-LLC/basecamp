import { randomBytes } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { buildSettingsSchema, type ImportAppInput } from "@onenomad/schema/entities/app";
import { bucketLimits, defaultBucketPrefix } from "@onenomad/schema/entities/bucket";
import { serviceLimits } from "@onenomad/schema/entities/service";
import type { EnvironmentKind } from "@onenomad/schema/entities/environment";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { idPrefixes, newId } from "@onenomad/schema/ids";
import { routes } from "@onenomad/schema/routes/registry";
import { recordAudit, routeAuditAction } from "../audit.ts";
import { newProjectProtection, refreshProtection } from "../protection/refresh.ts";
import { actorOf, loadActorLabels } from "../auth/actors.ts";
import type { Principal } from "../auth/authorize.ts";
import { encrypt } from "../crypto.ts";
import { aliasOf } from "../buckets/view.ts";
import { PROVISION_BUCKET_JOB_TYPE, type PendingAttach } from "../buckets/provision.job.ts";
import { app, bucket, envVar, environment, project, projectMember, server, service, serviceAttachment } from "../db/schema.ts";
import { alreadyLive, deployFromGit, findRepository, hasBranch, planGitDeploy, queueGitDeployment, resolveCommit, type GithubSource } from "../github/source.ts";
import { validationFailed } from "../http/errors.ts";
import type { Ctx, Registrar } from "../http/handle.ts";
import { enqueue } from "../jobs/queue.ts";
import { autoAddress } from "../proxy/address.ts";
import { kinds } from "../services/kinds.ts";
import { PROVISION_JOB_TYPE } from "../services/provision.job.ts";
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
  // Production is `main` when the repository has one, so a repository whose default branch is something else still starts on main. hasBranch is null when GitHub cannot say: then the default branch.
  const branch = body.branch ?? (repo.defaultBranch !== "main" && await hasBranch(ctx.deps, orgId, { repo: repo.fullName, installationId: repo.installationId }, "main") ? "main" : repo.defaultBranch);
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
  // One row per variable and kind. A generated secret is made per kind, so a preview never holds production's.
  const projectSlug = existing?.slug ?? newProject!.slug;
  const { appsDomain, ipTls } = ctx.deps.config;
  // shortcut: an app address is set for production only (a preview's address is its branch's), until preview variables can be set per branch.
  const appUrl = () => `${appsDomain || ipTls ? "https" : "http"}://${autoAddress({ appSlug: slug, projectSlug, serverIp: srv.address, domain: srv.wildcardDomain })}`;
  const vars = (body.env ?? []).flatMap((v) => v.generate === "appUrl"
    ? v.target.filter((k) => k === "production").map((kind) => ({ kind, key: v.key, value: appUrl(), secret: v.secret }))
    : v.target.map((kind) => ({ kind, key: v.key, value: v.generate === "secret" ? randomBytes(32).toString("base64url") : v.value!, secret: v.secret || v.generate === "secret" })));
  const stores = await planStores(ctx, orgId, { name, slug, vars });
  return { orgId, srv, repo, branch, source, name, slug, commit, buildSettings, newProject, vars, ...stores, body };
}

/** The databases and buckets the import makes for the app (`body.services`): checked, named and counted before anything is written. */
async function planStores(ctx: ImportCtx, orgId: string, a: { name: string; slug: string; vars: { key: string }[] }) {
  const wanted = ctx.body.services ?? [];
  const services: { kind: string; name: string; slug: string; variable: string; extensions: "vector"[] }[] = [];
  const buckets: { name: string; prefix: string }[] = [];
  if (!wanted.length) return { services, buckets };
  if (!ctx.principal!.isOwner) {
    throw new ApiException(apiError("forbidden", { reason: "owner_only" }, {
      message: "Creating databases and buckets is the owner's, so an import with services needs the owner.",
      hint: "Import without services and ask the owner to create and attach them, or ask the owner to import.",
    }));
  }
  const { db } = ctx.deps;
  const own = new Set(a.vars.map((v) => v.key));
  const used = new Set<string>();
  const problems: { in: "body"; path: string; message: string }[] = [];
  wanted.forEach((w, i) => {
    const variable = w.variable ?? (w.kind === "bucket" ? defaultBucketPrefix : kinds[w.kind]!.defaultVariable);
    const at = `services.${i}`;
    if (w.kind === "bucket" && variable.length > 30) problems.push({ in: "body", path: `${at}.variable`, message: "A bucket's prefix is at most 30 characters." });
    if (w.extensions?.length && w.kind !== "postgres") problems.push({ in: "body", path: `${at}.extensions`, message: "Only Postgres takes extensions." });
    if (used.has(variable)) problems.push({ in: "body", path: `${at}.variable`, message: `Two services use ${variable}.` });
    if (w.kind !== "bucket" && own.has(variable)) problems.push({ in: "body", path: `${at}.variable`, message: `${variable} is also in env: leave it out there, the service sets it.` });
    used.add(variable);
  });
  if (problems.length) throw validationFailed(problems);

  const takenServices = new Set((await db.select({ slug: service.slug }).from(service).where(eq(service.organisationId, orgId))).map((r) => r.slug));
  const takenBuckets = new Set((await db.select({ name: bucket.name }).from(bucket).where(eq(bucket.organisationId, orgId))).map((r) => r.name));
  for (const w of wanted) {
    if (w.kind === "bucket") {
      const bucketName = freeSlug(slugify(`${a.slug}-files`, "files").slice(0, 34).replace(/-+$/, ""), takenBuckets);
      takenBuckets.add(bucketName);
      buckets.push({ name: bucketName, prefix: w.variable ?? defaultBucketPrefix });
    } else {
      const serviceSlug = freeSlug(slugify(`${a.slug}-${w.kind}`, w.kind), takenServices);
      takenServices.add(serviceSlug);
      services.push({ kind: w.kind, name: `${a.name} ${w.kind === "postgres" ? "database" : "Redis"}`.slice(0, 100), slug: serviceSlug, variable: w.variable ?? kinds[w.kind]!.defaultVariable, extensions: w.extensions ?? [] });
    }
  }
  if (takenServices.size > serviceLimits.perAccount) {
    throw new ApiException(apiError("conflict", { reason: "too_many_services", limit: serviceLimits.perAccount }, { message: `This account would have more than ${serviceLimits.perAccount} data services, the most it may have.`, hint: "Delete one you no longer use, or import without it." }));
  }
  if (takenBuckets.size > bucketLimits.perAccount) {
    throw new ApiException(apiError("conflict", { reason: "too_many_buckets", limit: bucketLimits.perAccount }, { message: `This account would have more than ${bucketLimits.perAccount} buckets, the most it may have.`, hint: "Delete one you no longer use, or import without it." }));
  }
  return { services, buckets };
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
      ...p.services.flatMap((s): DryRunPlan["wouldDo"] => [
        { action: "create service", target: s.slug, detail: { kind: s.kind, extensions: s.extensions } },
        { action: "attach service", target: `${s.slug} to ${target}`, detail: { variable: s.variable } },
      ]),
      ...p.buckets.flatMap((b): DryRunPlan["wouldDo"] => [
        { action: "create bucket", target: b.name, detail: { public: false } },
        { action: "attach bucket", target: `${b.name} to ${target}`, detail: { prefix: b.prefix, when: "as soon as the bucket is running" } },
      ]),
      { action: "fetch the commit from GitHub and build it", target, detail: { sha: p.commit.sha, message: p.commit.message, author: p.commit.author } },
    ],
    warnings: [
      ...(p.vars.length ? ["The variables are set before the first build is queued, so the first build uses them."] : []),
      ...(p.services.length || p.buckets.length ? ["Databases and buckets are made in the background, in seconds, while the app builds; the app starts with their variables."] : []),
    ],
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
      // Queued before the deploy, so the worker reaches them first.
      const now = clock();
      const audit = (action: keyof typeof routeAuditAction, target: { type: "service" | "bucket"; id: string }, detail: Record<string, unknown>) =>
        recordAudit(tx, { by: principal, action: routeAuditAction[action]!, target, organisationId: orgId, projectId: proj.id, ip: ctx.ip, detail: { ...detail, project: proj.slug, import: p.repo.fullName } });
      for (const s of p.services) {
        const kind = kinds[s.kind]!;
        const serviceId = newId(idPrefixes.service);
        await tx.insert(service).values({
          id: serviceId, organisationId: orgId, kind: s.kind, name: s.name, slug: s.slug, version: kind.defaultVersion, memoryMb: kind.defaultMemoryMb, extensions: s.extensions,
          credentials: encrypt(JSON.stringify(kind.newCredentials()), key), createdAt: now, updatedAt: now, ...actor,
        });
        await enqueue(tx, { organisationId: orgId, type: PROVISION_JOB_TYPE, payload: { serviceId } });
        await tx.insert(serviceAttachment).values({ serviceId, appId: id, organisationId: orgId, variable: s.variable, inProduction: true, inPreview: true, sensitive: true, createdAt: now });
        await audit("servicesCreate", { type: "service", id: serviceId }, { name: s.name, slug: s.slug, kind: s.kind, version: kind.defaultVersion, memoryMb: kind.defaultMemoryMb, extensions: s.extensions });
        await audit("servicesAttach", { type: "service", id: serviceId }, { name: s.name, slug: s.slug, app: p.slug, variable: s.variable });
      }
      for (const b of p.buckets) {
        const bucketId = newId(idPrefixes.bucket);
        await tx.insert(bucket).values({ id: bucketId, organisationId: orgId, name: b.name, alias: aliasOf(bucketId), public: false, maxSizeMb: null, createdAt: now, updatedAt: now, ...actor });
        const attach: PendingAttach[] = [{ appId: id, prefix: b.prefix }];
        await enqueue(tx, { organisationId: orgId, type: PROVISION_BUCKET_JOB_TYPE, payload: { bucketId, attach } });
        await audit("bucketsCreate", { type: "bucket", id: bucketId }, { name: b.name, public: false, maxSizeMb: null });
        await audit("bucketsAttach", { type: "bucket", id: bucketId }, { name: b.name, app: p.slug, prefix: b.prefix, when: "once running" });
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
