import { useState } from "react";
import { brand, redeployCommand } from "@onenomad/schema/brand";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import { api, useLoad } from "../api.ts";
import { ago, failureTitle, agoInline } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { Actor, Cmd, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { SyncDialog } from "./github.tsx";
import { UsageSection } from "./UsageCharts.tsx";
import { branchOf, DepRow, LiveStatus, RedeployDialog, deploymentPath, RollbackDialog, Source, useAppScope, useEnvironments } from "./parts.tsx";

// S6. Is it live, which version, and the way back. The live deployment is the one with status live (one per environment).

export function AppOverview({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [rollback, setRollback] = useState<{ target?: Deployment } | null>(null);
  const [redeploy, setRedeploy] = useState<Deployment | null>(null);
  const [sync, setSync] = useState(false);
  const envs = useEnvironments(projectRef, appRef);
  const deps = useLoad(async (signal) => {
    const params = { project: projectRef, app: appRef };
    const [live, recent] = await Promise.all([
      // Production only: this card is the production deployment, and a failed preview is not a production failure.
      api.deploymentsList({ params, query: { limit: 1, status: "live", environment: "production" }, signal }),
      api.deploymentsList({ params, query: { limit: 5, environment: "production" }, signal }),
    ]);
    return { live: live.items[0] ?? null, recent: recent.items };
  }, [projectRef, appRef]);
  const { project, app } = scope.data ?? {};
  const live = deps.data?.live;
  const newest = deps.data?.recent[0];
  const newerFailure = newest?.status === "failed" && (!live || newest.createdAt > live.createdAt) ? newest : null;

  return (
    <Shell nav="Overview" project={project} app={app} title="Overview">
      {scope.error && <ProblemNote problem={scope.error} className="mb-4" />}
      {deps.error && <ProblemNote problem={deps.error} className="mb-4" />}
      {!project || !app || !deps.data ? (scope.loading || deps.loading) && <Skeleton rows={4} /> : (
        <>
          {rollback && <RollbackDialog project={project} app={app} target={rollback.target} onClose={() => setRollback(null)} />}
          {redeploy && <RedeployDialog project={project} app={app} from={redeploy} onClose={() => setRedeploy(null)} />}
          {sync && <SyncDialog project={project} app={app} onClose={() => setSync(false)} />}
          <section className="card" aria-labelledby="prod-title">
            <div className="card-head">
              <h1 className="card-title" id="prod-title">Production Deployment</h1>
              <div className="card-actions">
                <button className="btn" type="button" disabled={!live} onClick={() => setRollback({})}><Icon name="rotate-ccw" />Roll Back</button>
                {app.url && <a className="btn btn-primary" href={app.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
              </div>
            </div>
            <div className="card-body">
              {live ? (
                <dl className="facts">
                  <div className="fact-span-2">
                    <dt className="fact-label">Deployment</dt>
                    <dd className="fact-value"><Link className="mono ulink" to={deploymentPath(project, app, live.id)}>{live.id}</Link><span className="badge">Current</span></dd>
                  </div>
                  <div className="fact-span-2">
                    <dt className="fact-label">Domains</dt>
                    <dd className="fact-value">{app.url ? <a className="ulink actor" href={app.url} target="_blank" rel="noreferrer">{new URL(app.url).host}<Icon name="arrow-up-right" className="icon-sm" /></a> : <span className="fg-2">None yet</span>}</dd>
                  </div>
                  <div>
                    <dt className="fact-label">Status</dt>
                    <dd className="fact-value"><LiveStatus app={app} live={live} /></dd>
                  </div>
                  <div>
                    <dt className="fact-label">Created</dt>
                    <dd className="fact-value"><span className="fg-2">{ago(live.createdAt)} by</span><Actor actor={live.createdBy} /></dd>
                  </div>
                  <div className="fact-span-2">
                    <dt className="fact-label">Source</dt>
                    <dd className="fact-lines"><Source d={live} /><span className="gitref fg-2"><span className="mono truncate">{live.rolledBackFrom ? `Rollback of ${live.rolledBackFrom}` : live.ref}</span></span></dd>
                  </div>
                </dl>
              ) : (
                <div className="stack-4">
                  <div>
                    <div className="medium">{newest ? "Nothing is live" : "Not deployed yet"}</div>
                    <div className="fg-2">{newest ? "No deployment of this app has gone live yet." : "Deploy the app's folder from your terminal. It goes live when its health check passes."}</div>
                  </div>
                  <Cmd prompt text={`${brand.cliCommand} deploy --project ${project.slug} --app ${app.slug}`} />
                </div>
              )}
            </div>
            <div className="card-foot">
              <span>To update production, run <span className="mono">{redeployCommand}</span> in the app's folder.</span>
              <div className="card-actions">
                <Link className="btn" to={`${appPath(project, app)}/deployments`}><Icon name="list" />Deployments</Link>
                <Link className="btn" to={`${appPath(project, app)}/settings`}><Icon name="settings" />Settings</Link>
              </div>
            </div>
          </section>

          {app.source.type === "github" && (
            <section className="card mt-2" aria-labelledby="src-title">
              <div className="card-head card-head-sm">
                <h2 className="card-title" id="src-title"><Icon name="git-branch" className="icon-sm" />Repository</h2>
                <div className="card-actions"><button className="btn" type="button" onClick={() => setSync(true)}><Icon name="refresh-cw" />Sync</button></div>
              </div>
              <div className="card-body">
                <dl className="facts">
                  <div className="fact-span-2"><dt className="fact-label">Repository</dt><dd className="fact-value"><a className="ulink actor" href={`https://github.com/${app.source.repo}`} target="_blank" rel="noreferrer"><span className="mono">{app.source.repo}</span><Icon name="arrow-up-right" className="icon-sm" /></a></dd></div>
                  <div><dt className="fact-label">Production branch</dt><dd className="fact-value"><Icon name="git-branch" className="icon-sm" /><span className="mono">{app.source.branch}</span></dd></div>
                  <div><dt className="fact-label">Live commit</dt><dd className="fact-value">{live?.commit ? <span className="truncate" title={live.commit.message}><span className="mono">{live.commit.sha.slice(0, 7)}</span> <span className="fg-2">{live.commit.message}</span></span> : <span className="fg-2">None yet</span>}</dd></div>
                </dl>
              </div>
              <div className="card-foot"><span>{app.deployOnPush ? "A push to the production branch deploys it; Sync deploys its latest commit now." : "Deploy on push is off: a push to the production branch builds nothing until you Sync."} Other branches get previews.</span><Link className="link" to={`${appPath(project, app)}/previews`}>Previews</Link></div>
            </section>
          )}

          {newerFailure && (
            <div className="alert-card mt-2">
              <Icon name="circle-alert" />
              <div>
                <span className="medium">The newest deploy failed: {newerFailure.failure ? failureTitle(newerFailure.failure.kind, newerFailure.failure.step).toLowerCase() : "see why"}.</span>{" "}
                <span className="fg-2">{live ? "Production is unaffected." : ""} </span>
                <Link className="link" to={deploymentPath(project, app, newerFailure.id)}>See why and how to fix it</Link>
              </div>
            </div>
          )}

          <UsageSection project={projectRef} app={appRef} />

          <section className="section" aria-labelledby="recent-title">
            <div className="section-head">
              <h2 className="h2" id="recent-title">Recent Deployments</h2>
              <Link className="link text-sm" to={`${appPath(project, app)}/deployments`}>All deployments</Link>
            </div>
            {deps.data.recent.length === 0
              ? <div className="empty">No deployments yet. They appear here as soon as one starts.</div>
              : <div className="list">{deps.data.recent.map((d) => <DepRow key={d.id} d={d} project={project} app={app} branch={branchOf(envs.data, d)} onRollback={(t) => setRollback({ target: t })} onRedeploy={setRedeploy} />)}</div>}
          </section>
          <p className="foot-note"><span>In <Link className="ulink" to={projectPath(project)}>{project.name}</Link> · created {agoInline(app.createdAt)}</span></p>
        </>
      )}
    </Shell>
  );
}
