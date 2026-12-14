import { useEffect, useRef, useState } from "react";
import { brand } from "@onenomad/schema/brand";
import type { App } from "@onenomad/schema/entities/app";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import type { Project, ProjectListItem } from "@onenomad/schema/entities/project";
import { api, useLoad } from "../api.ts";
import { inProgress, liveStatus, statusLabel, statusTone } from "../format.ts";
import { Link } from "../router.tsx";
import { useSession } from "../session.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { Cmd, Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";
import { AddNewMenu } from "./add-new.tsx";
import { NewProjectDialog } from "./dialogs.tsx";
import { GitHubStep } from "./github.tsx";

// S3. One projectsList call: each project comes with its apps, their live address and their newest deployment's status.

export interface AppWithLatest { app: App; latest: Deployment | null }
export interface ProjectSummary { project: Project; apps: AppWithLatest[] }

export async function loadApps(project: Project, signal: AbortSignal): Promise<AppWithLatest[]> {
  const apps = await api.appsList({ params: { project: project.id }, query: { limit: 100 }, signal });
  return Promise.all(apps.items.map(async (app) => {
    const deps = await api.deploymentsList({ params: { project: project.id, app: app.id }, query: { limit: 1, environment: "production" }, signal });
    return { app, latest: deps.items[0] ?? null };
  }));
}

/** The state that matters most across a project's apps: an app that is down, then a failure, then work in progress, then live. */
export function headline(statuses: (string | null | undefined)[]): string | null {
  const s = statuses.filter((x): x is string => !!x);
  if (s.includes("down")) return "down";
  if (s.includes("failed")) return "failed";
  if (s.some((x) => inProgress.has(x))) return "building";
  if (s.length) return "live";
  return null;
}

export function Ring({ status }: { status: string | null }) {
  if (!status) return <span className="ring" role="img" aria-label="Not deployed"><Icon name="circle-dashed" className="icon-sm" /></span>;
  const tone = statusTone(status);
  const name = { live: "check", failed: "exclamation", building: "loader-circle" }[tone] ?? "circle";
  return <span className="ring" data-s={tone} role="img" aria-label={statusLabel(status)}><Icon name={name} className="icon-sm" /></span>;
}

const hostOf = (url: string | null) => (url ? new URL(url).host : null);

function ProjectCard({ p }: { p: ProjectListItem }) {
  const host = p.apps.map((a) => hostOf(a.url)).find(Boolean);
  const deployed = p.apps.filter((a) => a.latestDeploymentStatus);
  return (
    <div className="proj">
      <div className="proj-top">
        <span className="tile" aria-hidden="true">{p.name.charAt(0).toUpperCase()}</span>
        <div className="two-line">
          <Link className="proj-name truncate stretched" to={projectPath(p)}>{p.name}</Link>
          <span className="fg-2 truncate text-sm">{host ?? p.slug}</span>
        </div>
        <Ring status={headline(p.apps.map((a) => liveStatus(a, a.latestDeploymentStatus)))} />
      </div>
      <div className="proj-meta">
        <div className="proj-line"><Icon name="box" className="icon-sm" /><span className="truncate medium">{p.apps.length === 0 ? "No apps yet" : `${p.apps.length} ${p.apps.length === 1 ? "app" : "apps"}`}</span></div>
        {deployed.length
          ? <div className="proj-line fg-2"><Icon name="circle-arrow-up" className="icon-sm" /><span className="truncate">{deployed.map((a) => `${a.slug} ${statusLabel(liveStatus(a, a.latestDeploymentStatus)!).toLowerCase()}`).join(", ")}</span></div>
          : <div className="proj-line fg-2"><Icon name="terminal" className="icon-sm" /><span className="truncate">Not deployed yet</span></div>}
      </div>
    </div>
  );
}

function FirstRun({ onEmpty }: { onEmpty: () => void }) {
  const { user } = useSession();
  const health = useLoad((signal) => api.healthGet({ signal }), []);
  const nd = brand.cliCommand;
  return (
    <div className="first-run">
      <h1 className="h1">Deploy your first app</h1>
      <p className="lede">Your server is ready. Create a project here, or deploy a folder from your terminal, and the app will be live at its own address in a few minutes. <Learn topic="gettingStarted" /></p>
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
                <Link className="btn btn-primary btn-lg" to="/new"><Icon name="git-branch" />Import Git Repository</Link>
                <p className="note"><button className="link link-button" type="button" onClick={onEmpty}>Or create an empty project</button></p>
              </div>
              <div className="or">or</div>
              <div>
                <div className="label mb-2">From a folder on your computer</div>
                <Cmd multi text={`${nd} login ${location.origin}\n${nd} projects create "My project"\n${nd} deploy --project my-project --app web --create`} />
              </div>
            </div>
            <p className="note">Working with an agent? <Link className="link" to="/account/tokens?new=1">Create a token</Link> and it can deploy for you.</p>
          </div>
        </li>
        <GitHubStep />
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
    return { projects: projects.items, health };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); search.current?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const action = <AddNewMenu onEmpty={() => setCreating(true)} />;
  const projects = data.data?.projects ?? [];
  const shown = projects.filter((p) => p.name.toLowerCase().includes(filter.toLowerCase()) || p.slug.includes(filter.toLowerCase()));
  const failed = projects.flatMap((p) => p.apps.filter((a) => a.latestDeploymentStatus === "failed").map((a) => ({ project: p, app: a })));

  return (
    <Shell nav="Projects" title="Overview" action={action}>
      {creating && <NewProjectDialog onClose={() => setCreating(false)} />}
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {data.loading && !data.data ? <Skeleton rows={4} /> : data.data && projects.length === 0 ? <FirstRun onEmpty={() => setCreating(true)} /> : data.data && (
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
                  {failed.map(({ project, app }) => (
                    <div className="alert-row" key={app.id}>
                      <Icon name="circle-alert" />
                      <div>
                        <div className="medium">The newest deploy of {app.slug} failed</div>
                        <div className="fg-2">
                          In {project.name}. {app.url ? "The previous version is still live. " : ""}
                          <Link className="link" to={appPath(project, app)}>See why</Link>
                        </div>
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
                : <div className="proj-grid">{shown.map((p) => <ProjectCard key={p.id} p={p} />)}</div>}
            </div>
          </div>
        </>
      )}
    </Shell>
  );
}
