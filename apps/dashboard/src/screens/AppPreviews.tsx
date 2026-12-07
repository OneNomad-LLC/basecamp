import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { MAX_PREVIEWS_PER_APP, type EnvironmentView } from "@onenomad/schema/entities/environment";
import { api, useLoad } from "../api.ts";
import { ago } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, Shell } from "../shell.tsx";
import { Cmd, Icon, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { deploymentPath, PlanDialog, useAppScope } from "./parts.tsx";

// An app's previews: one environment per branch that was deployed to, each with its own address. Production is listed on the
// overview; removing a preview takes its containers, address, images, logs and deployments with it.

export function AppPreviews({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const envs = useLoad((signal) => api.environmentsList({ params: { project: projectRef, app: appRef }, signal }), [projectRef, appRef]);
  const [removing, setRemoving] = useState<EnvironmentView | null>(null);
  const { project, app } = scope.data ?? {};
  const previews = (envs.data?.items ?? []).filter((e) => e.kind === "preview");

  return (
    <Shell nav="Previews" project={project} app={app} title="Previews">
      {removing && (
        <PlanDialog title="Remove Preview" danger submitLabel="Remove Preview" busyLabel="Removing…" onClose={() => setRemoving(null)}
          lede={<>Remove the preview of <span className="mono">{removing.branch}</span>: its container, address, images, logs and deployments. Production is not touched.</>}
          plan={(signal) => api.environmentsRemove({ params: { project: projectRef, app: appRef, environment: removing.id }, dryRun: true, signal })}
          run={async () => { await api.environmentsRemove({ params: { project: projectRef, app: appRef, environment: removing.id }, timeoutMs: 120_000 }); toast(`The preview of ${removing.branch} is removed.`); setRemoving(null); envs.reload(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Previews</h1><p className="lede">Each branch you deploy gets its own environment and address. Production is untouched.</p></div>
      </div>
      {(scope.error ?? envs.error) && <ProblemNote problem={(scope.error ?? envs.error)!} className="mb-4" />}
      {!envs.data || !project || !app ? envs.loading && <Skeleton rows={3} /> : previews.length === 0 ? (
        <div className="card">
          <div className="card-body stack-4">
            <div><div className="medium">No previews yet</div><div className="fg-2">Deploy a branch to its own address. A push to a branch of a connected repository does the same.</div></div>
            <Cmd prompt text={`${brand.cliCommand} deploy --project ${project.slug} --app ${app.slug} --preview my-branch`} />
          </div>
        </div>
      ) : (
        <div className="list">
          {previews.map((e) => (
            <div className="list-row prev-row" key={e.id}>
              <div className="truncate"><span className="gitref"><Icon name="git-branch" className="icon-sm" /><span className="row-title mono truncate">{e.branch ?? "(no branch)"}</span></span></div>
              <div data-c="addr" className="truncate">
                {e.url ? <a className="ulink actor" href={e.url} target="_blank" rel="noreferrer"><span className="truncate">{new URL(e.url).host}</span><Icon name="arrow-up-right" className="icon-sm" /></a> : <span className="fg-2">Not live</span>}
              </div>
              <div data-c="live" className="truncate">
                {e.liveDeploymentId ? <Link className="mono ulink truncate" to={deploymentPath(project, app, e.liveDeploymentId)}>{e.liveDeploymentId}</Link> : <span className="fg-2">No live deployment</span>}
              </div>
              <div data-c="when" className="fg-2 nowrap">{ago(e.updatedAt)}</div>
              <div data-c="more"><Menu label={`Actions for the preview of ${e.branch ?? e.id}`} items={[{ label: "Remove", icon: "trash-2", danger: true, onSelect: () => setRemoving(e) }]} /></div>
            </div>
          ))}
        </div>
      )}
      <p className="foot-note"><span>At most {MAX_PREVIEWS_PER_APP} previews per app: each is a running container. Previews use the <Link className="ulink" to={`${appPath(project ?? { slug: projectRef }, app ?? { slug: appRef })}/variables?kind=preview`}>preview variables</Link>.</span></p>
    </Shell>
  );
}
