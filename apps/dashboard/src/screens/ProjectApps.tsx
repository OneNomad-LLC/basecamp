import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { api, useLoad } from "../api.ts";
import { ago, statusLabel } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { ActorMark, Cmd, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { NewAppDialog } from "./dialogs.tsx";
import { ImportDialog } from "./github.tsx";
import { loadApps, Ring } from "./Projects.tsx";

// S5. A project's apps, each with the state of its newest deployment.

export function ProjectApps({ projectRef }: { projectRef: string }) {
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const data = useLoad(async (signal) => {
    const project = await api.projectsGet({ params: { project: projectRef }, signal });
    return { project, apps: await loadApps(project, signal) };
  }, [projectRef]);
  const project = data.data?.project;
  const newApp = <button className="btn btn-ghost" type="button" onClick={() => setCreating(true)} disabled={!project}><Icon name="plus" /><span>New App</span></button>;

  return (
    <Shell nav="Apps" project={project} title={project?.name ?? "Project"} action={newApp}>
      {creating && project && <NewAppDialog project={project} onClose={() => setCreating(false)} />}
      {importing && project && <ImportDialog project={project} onClose={() => setImporting(false)} />}
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!data.data ? data.loading && <Skeleton rows={3} /> : (
        <>
          <div className="page-head">
            <div>
              <h1 className="h1">{data.data.project.name}</h1>
              <p className="lede"><span className="mono">{data.data.project.slug}</span> · created {ago(data.data.project.createdAt).toLowerCase()}</p>
            </div>
            <div className="btn-row">
              <button className="btn" type="button" onClick={() => setImporting(true)}><Icon name="git-branch" />Import from GitHub</button>
              <button className="btn btn-primary" type="button" onClick={() => setCreating(true)}><Icon name="plus" />New App</button>
            </div>
          </div>
          {data.data.apps.length === 0 ? (
            <div className="card">
              <div className="card-body stack-4">
                <div><div className="medium">No apps yet</div><div className="fg-2">Create one here, or deploy a folder and the app is created with it.</div></div>
                <Cmd prompt text={`${brand.cliCommand} deploy --project ${data.data.project.slug} --app web --create`} />
              </div>
            </div>
          ) : (
            <div className="proj-grid proj-grid-3">
              {data.data.apps.map(({ app, latest }) => (
                <div className="proj" key={app.id}>
                  <div className="proj-top">
                    <span className="tile" aria-hidden="true">{app.name.charAt(0).toUpperCase()}</span>
                    <div className="two-line">
                      <Link className="proj-name truncate stretched" to={appPath(data.data!.project, app)}>{app.name}</Link>
                      <span className="fg-2 truncate text-sm">{app.url ? new URL(app.url).host : "No address until it is live"}</span>
                    </div>
                    <Ring status={latest?.status ?? null} />
                  </div>
                  <div className="proj-meta">
                    <div className="proj-line"><Icon name="settings" className="icon-sm" /><span className="truncate">Port <span className="num">{app.port}</span> · {app.memoryLimitMb} MB · health {app.healthCheckPath}</span></div>
                    {latest
                      ? <div className="proj-line fg-2"><ActorMark actor={latest.createdBy} /><span className="truncate">{statusLabel(latest.status)} · {ago(latest.createdAt)}</span></div>
                      : <div className="proj-line fg-2"><Icon name="terminal" className="icon-sm" /><span className="truncate">Not deployed yet</span></div>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Shell>
  );
}
