import { useEffect, useRef, useState } from "react";
import { brand } from "@nomad-deploy/schema/brand";
import type { App } from "@nomad-deploy/schema/entities/app";
import type { Deployment } from "@nomad-deploy/schema/entities/deployment";
import type { Project } from "@nomad-deploy/schema/entities/project";
import { api, useLoad } from "../api.ts";
import { ago, failureTitle, inProgress, statusLabel, statusTone } from "../format.ts";
import { Link } from "../router.tsx";
import { useSession } from "../session.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { ActorMark, Cmd, EnvPill, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { NewProjectDialog } from "./dialogs.tsx";

// S3. The API has no "projects with their latest deployment" call, so this asks for each project's apps and each app's
// newest deployment: 1 + P + A requests. Fine for one owner's server; a summary endpoint would make it one.

export interface AppWithLatest { app: App; latest: Deployment | null }
export interface ProjectSummary { project: Project; apps: AppWithLatest[] }

export async function loadApps(project: Project, signal: AbortSignal): Promise<AppWithLatest[]> {
  const apps = await api.appsList({ params: { project: project.id }, query: { limit: 100 }, signal });
  return Promise.all(apps.items.map(async (app) => {
    const deps = await api.deploymentsList({ params: { project: project.id, app: app.id }, query: { limit: 1 }, signal });
    return { app, latest: deps.items[0] ?? null };
  }));
}

/** The state that matters most across a project's apps: a failure, then work in progress, then live. */
export function headline(apps: AppWithLatest[]): string | null {
  const s = apps.map((a) => a.latest?.status).filter((x): x is string => !!x);
  if (s.includes("failed")) return "failed";
  if (s.some((x) => inProgress.has(x))) return "building";
  if (s.length) return "live";
  return null;
}

export function Ring({ status }: { status: string | null }) {
  if (!status) return <span className="ring" role="img" aria-label="Not deployed"><Icon name="circle-dashed" className="icon-sm" /></span>;
  const tone = statusTone(status);
  const name = { live: "check", failed: "x", building: "loader-circle" }[tone] ?? "circle";
  return <span className="ring" data-s={tone} role="img" aria-label={statusLabel(status)}><Icon name={name} className="icon-sm" /></span>;
}

const hostOf = (url: string | null) => (url ? new URL(url).host : null);

function ProjectCard({ s }: { s: ProjectSummary }) {
  const newest = s.apps.map((a) => a.latest).filter((d): d is Deployment => !!d).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const newestApp = s.apps.find((a) => a.latest?.id === newest?.id)?.app;
  const host = s.apps.map((a) => hostOf(a.app.url)).find(Boolean);
  return (
    <div className="proj">
      <div className="proj-top">
        <span className="tile" aria-hidden="true">{s.project.name.charAt(0).toUpperCase()}</span>
        <div className="two-line">
          <Link className="proj-name truncate stretched" to={projectPath(s.project)}>{s.project.name}</Link>
          <span className="fg-2 truncate text-sm">{host ?? s.project.slug}</span>
        </div>
        <Ring status={headline(s.apps)} />
      </div>
      <div className="proj-meta">
        <div className="proj-line"><Icon name="box" className="icon-sm" /><span className="truncate medium">{s.apps.length === 0 ? "No apps yet" : s.apps.map((a) => a.app.slug).join(", ")}</span></div>
        {newest && newestApp
          ? <div className="proj-line fg-2"><ActorMark actor={newest.createdBy} /><span className="truncate">{newestApp.slug} {statusLabel(newest.status).toLowerCase()} · {ago(newest.createdAt)}</span></div>
          : <div className="proj-line fg-2"><Icon name="terminal" className="icon-sm" /><span className="truncate">Not deployed yet</span></div>}
      </div>
    </div>
  );
}

function FirstRun({ onNew }: { onNew: () => void }) {
  const { user } = useSession();
  const health = useLoad((signal) => api.healthGet({ signal }), []);
  const nd = brand.cliCommand;
  return (
    <div className="first-run">
      <h1 className="h1">Deploy your first app</h1>
      <p className="lede">Your server is ready. Create a project here, or deploy a folder from your terminal, and the app will be live at its own address in a few minutes.</p>
      <ol className="checklist">
        <li data-done>
          <span className="tick"><Icon name="check" className="icon-xs" /></span>
          <div><div className="item-title">Server installed</div><div className="item-body"><span className="mono">{location.host}</span>{health.data && <>, version {health.data.version}</>}</div></div>
        </li>
        <li data-done>
          <span className="tick"><Icon name="check" className="icon-xs" /></span>
          <div><div className="item-title">Owner account created</div><div className="item-body">{user.email}</div></div>
        </li>
        <li>
          <span className="tick" aria-hidden="true" />
          <div>
            <div className="item-title">Deploy an app</div>
            <div className="paths">
              <div>
                <div className="label mb-2">From the dashboard</div>
                <button className="btn btn-primary btn-lg" type="button" onClick={onNew}><Icon name="plus" />New Project</button>
              </div>
              <div className="or">or</div>
              <div>
                <div className="label mb-2">From a folder on your computer</div>
                <Cmd multi text={`${nd} login ${location.origin}\n${nd} projects create "My project"\n${nd} deploy --project my-project --app web --create`} />
              </div>
            </div>
            <p className="note">Working with an agent? <Link className="link" to="/tokens?new=1">Create a token</Link> and it can deploy for you.</p>
          </div>
        </li>
      </ol>
    </div>
  );
}

export function Projects() {
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const data = useLoad(async (signal) => {
    const [projects, health] = await Promise.all([api.projectsList({ query: { limit: 100 }, signal }), api.healthGet({ signal })]);
    const summaries = await Promise.all(projects.items.map(async (project) => ({ project, apps: await loadApps(project, signal) })));
    return { summaries, health };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); search.current?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const action = <button className="btn btn-ghost" type="button" onClick={() => setCreating(true)}><Icon name="plus" /><span>New Project</span></button>;
  const summaries = data.data?.summaries ?? [];
  const shown = summaries.filter((s) => s.project.name.toLowerCase().includes(filter.toLowerCase()) || s.project.slug.includes(filter.toLowerCase()));
  const all = summaries.flatMap((s) => s.apps.filter((a) => a.latest).map((a) => ({ ...a, latest: a.latest!, project: s.project })));
  const failed = all.filter((a) => a.latest.status === "failed");
  const recent = [...all].sort((a, b) => b.latest.createdAt.localeCompare(a.latest.createdAt)).slice(0, 5);

  return (
    <Shell nav="Projects" title="Overview" action={action}>
      {creating && <NewProjectDialog onClose={() => setCreating(false)} />}
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {data.loading && !data.data ? <Skeleton rows={4} /> : data.data && summaries.length === 0 ? <FirstRun onNew={() => setCreating(true)} /> : data.data && (
        <>
          <div className="toolbar">
            <div className="search grow">
              <Icon name="search" />
              <input ref={search} className="input" type="search" placeholder="Search projects" aria-label="Search projects" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <span className="kbd" aria-hidden="true">/</span>
            </div>
          </div>
          <div className="cols mt-6">
            <div>
              <h2 className="eyebrow">Server</h2>
              <div className="card">
                <div>
                  {Object.entries(data.data.health.checks).map(([name, state]) => (
                    <div className="mini-row" key={name}>
                      <span className="grow">{name.charAt(0).toUpperCase() + name.slice(1)}</span>
                      <span className="status" data-s={state === "ok" ? "live" : "failed"}><span className="dot" />{state === "ok" ? "Working" : state === "fail" ? "Not working" : state}</span>
                    </div>
                  ))}
                </div>
                <div className="card-foot"><span className="mono">{location.host}</span><span>Version {data.data.health.version}</span></div>
              </div>

              {failed.length > 0 && <>
                <h2 className="eyebrow mt-6">Alerts</h2>
                <div className="card">
                  {failed.map((a) => (
                    <div className="alert-row" key={a.latest.id}>
                      <Icon name="circle-alert" />
                      <div>
                        <div className="medium">A deploy of {a.app.slug} failed</div>
                        <div className="fg-2">
                          {a.latest.failure ? failureTitle(a.latest.failure.kind, a.latest.failure.step) : "It failed"}, {ago(a.latest.createdAt).toLowerCase()}, in {a.project.name}.
                          {a.latest.failure?.servingDeploymentId ? " The previous version is still live." : ""}{" "}
                          <Link className="link" to={`${appPath(a.project, a.app)}/deployments/${a.latest.id}`}>See why</Link>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </>}

              {recent.length > 0 && <>
                <h2 className="eyebrow mt-6">Latest Deployments</h2>
                <div className="card">
                  {recent.map((a) => (
                    <div className="mini-row" key={a.latest.id}>
                      <ActorMark actor={a.latest.createdBy} />
                      <div className="grow two-line gap-1">
                        <Link className="truncate stretched medium lh-24" to={`${appPath(a.project, a.app)}/deployments/${a.latest.id}`}>{a.app.slug} in {a.project.name}</Link>
                        <span className="pills"><EnvPill kind={a.latest.environmentKind} /><span className="pill" data-s={statusTone(a.latest.status)}><span className="dot" />{statusLabel(a.latest.status)}</span><span className="pill">{ago(a.latest.createdAt)}</span></span>
                      </div>
                    </div>
                  ))}
                </div>
              </>}
            </div>

            <div>
              <h2 className="eyebrow">Projects</h2>
              {shown.length === 0
                ? <div className="empty">No project matches “{filter}”.</div>
                : <div className="proj-grid">{shown.map((s) => <ProjectCard key={s.project.id} s={s} />)}</div>}
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
