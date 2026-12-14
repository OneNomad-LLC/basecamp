import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { api, useLoad } from "../api.ts";
import { formatBytes, formatPercent } from "../chart.ts";
import { ago, liveStatus, statusLabel, agoInline } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { ActorMark, Cmd, Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";
import { NewAppDialog } from "./dialogs.tsx";
import { loadApps, Ring } from "./Projects.tsx";

// S5. A project's apps, each with the state of its newest deployment.

export function ProjectApps({ projectRef }: { projectRef: string }) {
  const [creating, setCreating] = useState(false);
  const data = useLoad(async (signal) => {
    const project = await api.projectsGet({ params: { project: projectRef }, signal });
    // The usage line is an extra: the list is whole without it.
    const usage = await api.usageProject({ params: { project: projectRef }, signal }).then((u) => new Map(u.items.map((i) => [i.appId, i.latest])), () => new Map<string, null>());
    return { project, apps: await loadApps(project, signal), usage };
  }, [projectRef]);
  const project = data.data?.project;
  const newApp = <button className="btn btn-ghost" type="button" onClick={() => setCreating(true)} disabled={!project}><Icon name="plus" /><span>New Empty App</span></button>;

  return (
    <Shell nav="Apps" project={project} title={project?.name ?? "Project"} action={newApp}>
      {creating && project && <NewAppDialog project={project} onClose={() => setCreating(false)} />}
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!data.data ? data.loading && <Skeleton rows={3} /> : (
        <>
          <div className="page-head">
            <div>
              <h1 className="h1">{data.data.project.name}</h1>
              <p className="lede"><span className="mono">{data.data.project.slug}</span> · created {agoInline(data.data.project.createdAt)} <Learn topic="apps" /></p>
            </div>
            <div className="btn-row">
              <Link className="btn btn-primary" to={`/new?project=${encodeURIComponent(data.data.project.slug)}`}><Icon name="plus" />Add App</Link>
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
                    <Ring status={liveStatus(app, latest?.status)} />
                  </div>
                  <div className="proj-meta">
                    <div className="proj-line"><Icon name="settings" className="icon-sm" /><span className="truncate">Port <span className="num">{app.port}</span> · {app.memoryLimitMb} MB · health {app.healthCheckPath}</span></div>
                    {data.data!.usage.get(app.id) && <div className="proj-line fg-2"><Icon name="activity" className="icon-sm" /><span className="truncate">CPU {formatPercent(data.data!.usage.get(app.id)!.cpuPercent)} · memory {formatBytes(data.data!.usage.get(app.id)!.memoryBytes)}</span></div>}
                    {latest
                      ? <div className="proj-line fg-2"><ActorMark actor={latest.createdBy} /><span className="truncate">{app.downSince ? `Down · ${ago(app.downSince)}` : `${statusLabel(latest.status)} · ${ago(latest.createdAt)}`}</span></div>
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
