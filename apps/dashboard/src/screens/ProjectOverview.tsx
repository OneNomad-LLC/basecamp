import { useState } from "react";
import { brand } from "@onenomad/schema/brand";
import type { App } from "@onenomad/schema/entities/app";
import type { Deployment } from "@onenomad/schema/entities/deployment";
import type { Project } from "@onenomad/schema/entities/project";
import { api, useLoad } from "../api.ts";
import { formatCount, formatMs, formatRate } from "../chart.ts";
import { ago, inProgress, agoInline } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { Actor, Cmd, Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";
import { DataStatus, useWhile } from "./data-parts.tsx";
import { Stat } from "./Observability.tsx";
import { DepRow, deploymentPath, LiveStatus, RedeployDialog, RollbackDialog, Source } from "./parts.tsx";
import { storePath, typeLabel } from "./storage-parts.tsx";

// The project's landing page, as on Vercel: the production deployment, the last day's traffic and speed, recent deployments, and what is connected.
// One app shows just its section, with no Apps layer; several apps show one section per app, in the order the API lists them (each name opens the app).

/** Everything one app's section shows. Domains, traffic and speed are extras: the card stands without them. */
function useAppSummary(project: Project, app: App) {
  const params = { project: project.id, app: app.id };
  return useLoad(async (signal) => {
    const [live, recent, domains, metrics, insights] = await Promise.all([
      api.deploymentsList({ params, query: { limit: 1, status: "live", environment: "production" }, signal }),
      api.deploymentsList({ params, query: { limit: 5 }, signal }),
      api.domainsList({ params, signal }).then((r) => r.items, () => []),
      api.metricsApp({ params, query: { range: "24h", environment: "production" }, signal }).catch(() => null),
      api.insightsApp({ params, query: { range: "1d", environment: "production", device: "all" }, signal }).catch(() => null),
    ]);
    return { live: live.items[0] ?? null, recent: recent.items, domains, metrics, insights };
  }, [project.id, app.id]);
}

function AppSection({ project, app, heading }: { project: Project; app: App; heading: boolean }) {
  const sum = useAppSummary(project, app);
  const [rollback, setRollback] = useState<{ target?: Deployment } | null>(null);
  const [redeploy, setRedeploy] = useState<Deployment | null>(null);
  useWhile(!!sum.data?.recent.some((d) => inProgress.has(d.status)), sum.reload);
  const d = sum.data;
  const live = d?.live;
  const base = appPath(project, app);
  const Title = heading ? "h2" : "h1";
  const hosts = [...new Set([...(d?.domains.filter((x) => x.status === "verified").map((x) => x.hostname) ?? []), ...(app.url ? [new URL(app.url).host] : [])])];
  return (
    <>
      {rollback && <RollbackDialog project={project} app={app} target={rollback.target} onClose={() => setRollback(null)} />}
      {redeploy && <RedeployDialog project={project} app={app} from={redeploy} onClose={() => setRedeploy(null)} />}
      {sum.error && <ProblemNote problem={sum.error} className="mb-4" />}
      {!d ? sum.loading && <Skeleton rows={3} /> : (
        <>
          <section className="card" aria-label={`Production deployment of ${app.name}`}>
            <div className="card-head">
              <Title className="card-title">{heading ? <Link className="ulink" to={base}>{app.name}</Link> : "Production Deployment"}</Title>
              <div className="card-actions">
                {app.url && <a className="btn btn-primary" href={app.url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
                <button className="btn" type="button" disabled={!live} onClick={() => live && setRedeploy(live)}><Icon name="refresh-cw" />Redeploy</button>
                <button className="btn" type="button" disabled={!live} onClick={() => setRollback({})}><Icon name="rotate-ccw" />Roll Back</button>
                <Link className="btn" to={`${base}/logs`}><Icon name="scroll-text" />Logs</Link>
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
                    <dd className="fact-value">{hosts.length ? hosts.map((h) => <a key={h} className="ulink actor" href={`https://${h}`} target="_blank" rel="noreferrer">{h}<Icon name="arrow-up-right" className="icon-sm" /></a>) : <span className="fg-2">None yet</span>}</dd>
                  </div>
                  <div><dt className="fact-label">Status</dt><dd className="fact-value"><LiveStatus app={app} live={live} /></dd></div>
                  <div><dt className="fact-label">Created</dt><dd className="fact-value"><span className="fg-2">{ago(live.createdAt)} by</span><Actor actor={live.createdBy} /></dd></div>
                  <div className="fact-span-2">
                    <dt className="fact-label">Source</dt>
                    <dd className="fact-lines">
                      <Source d={live} />
                      {app.source.type === "github" && <span className="gitref fg-2"><Icon name="git-branch" className="icon-sm" /><span className="mono truncate">{app.source.branch}</span></span>}
                      <span className="gitref fg-2"><span className="truncate" title={live.commit?.message}>{live.rolledBackFrom ? `Rollback of ${live.rolledBackFrom}` : live.commit?.message ?? live.ref}</span></span>
                    </dd>
                  </div>
                </dl>
              ) : (
                <div className="stack-4">
                  <div>
                    <div className="medium">{d.recent.length ? "Nothing is live" : "Not deployed yet"}</div>
                    <div className="fg-2">Run the command below in the app's folder, or connect GitHub in <Link className="link" to={`${base}/settings`}>the app's settings</Link>. It goes live when its health check passes.</div>
                  </div>
                  <Cmd prompt text={`${brand.cliCommand} deploy --project ${project.slug} --app ${app.slug}`} />
                </div>
              )}
            </div>
          </section>

          <section className="card mt-2" aria-label={`Last 24 hours of ${app.name}`}>
            <div className="card-head card-head-sm"><h2 className="card-title">Last 24 Hours</h2></div>
            <div className="card-body">
              {!d.metrics || d.metrics.totals.requests === 0 ? (
                <div className="fg-2">No traffic yet. Requests are counted from the proxy's access log a minute or so after they happen.</div>
              ) : (
                <div className="obs-stats">
                  <Stat label="Requests" value={formatCount(d.metrics.totals.requests)} />
                  <Stat label="5xx rate" value={formatRate(d.metrics.totals.errorRate * 100)} />
                  <Stat label="Latency p95" value={d.metrics.totals.p95Ms === null ? "–" : formatMs(d.metrics.totals.p95Ms)} />
                </div>
              )}
              <div className="fg-2">
                {d.insights?.enabled
                  ? d.insights.totals.samples
                    ? <>Real Experience Score today: <span className="num medium">{d.insights.totals.score ?? "–"}</span> from {formatCount(d.insights.totals.samples)} page views.</>
                    : <>Speed Insights is on; no page views yet today.</>
                  : <>Speed Insights is off.</>}
              </div>
            </div>
            <div className="card-foot">
              <span>Production only.</span>
              <span className="card-actions"><Link className="link" to={`${base}/observability`}>Observability</Link><Link className="link" to={`${base}/speed-insights`}>Speed Insights</Link></span>
            </div>
          </section>

          <section className="section" aria-label={`Recent deployments of ${app.name}`}>
            <div className="section-head">
              <h2 className="h2">Recent Deployments</h2>
              <Link className="link text-sm" to={`${base}/deployments`}>All deployments</Link>
            </div>
            {d.recent.length === 0
              ? <div className="empty">No deployments yet. They appear here as soon as one starts.</div>
              : <div className="list">{d.recent.map((r) => <DepRow key={r.id} d={r} project={project} app={app} onRollback={(t) => setRollback({ target: t })} onRedeploy={setRedeploy} />)}</div>}
          </section>
        </>
      )}
    </>
  );
}

function Connected({ project }: { project: Project }) {
  const data = useLoad(async (signal) => {
    const [services, buckets, flags] = await Promise.all([
      api.servicesList({ params: { project: project.id }, signal }),
      api.bucketsList({ params: { project: project.id }, signal }),
      api.flagsList({ params: { project: project.slug }, query: { archived: false }, signal }).then((r) => r.items.length, () => null),
    ]);
    return { services: services.items, buckets: buckets.items, flags };
  }, [project.id]);
  const d = data.data;
  return (
    <section className="card mt-2" aria-labelledby="conn-title">
      <div className="card-head card-head-sm"><h2 className="card-title" id="conn-title">Storage and Flags</h2></div>
      <div className="card-body stack-3">
        {data.error && <ProblemNote problem={data.error} />}
        {!d ? data.loading && <Skeleton rows={1} /> : (
          <>
            {d.services.length + d.buckets.length === 0
              ? <div className="fg-2">No database or bucket is connected to this project's apps.</div>
              : <div className="list">
                {d.services.map((s) => <div className="list-row" key={s.id}><Link className="row-title truncate" to={storePath(s.id)}>{s.name}</Link><span className="fg-2 text-sm">{typeLabel(s.kind, s.version)}</span><DataStatus status={s.status} /></div>)}
                {d.buckets.map((b) => <div className="list-row" key={b.id}><Link className="row-title truncate" to={storePath(b.id)}>{b.name}</Link><span className="fg-2 text-sm">Bucket</span><DataStatus status={b.status} /></div>)}
              </div>}
            <div className="fg-2">{d.flags === null ? "Flags could not be loaded." : `${d.flags} feature ${d.flags === 1 ? "flag" : "flags"}.`}</div>
          </>
        )}
      </div>
      <div className="card-foot"><span /><span className="card-actions"><Link className="link" to={`${projectPath(project)}/storage`}>Storage</Link><Link className="link" to={`${projectPath(project)}/flags`}>Flags</Link></span></div>
    </section>
  );
}

export function ProjectOverview({ projectRef }: { projectRef: string }) {
  const data = useLoad(async (signal) => {
    const project = await api.projectsGet({ params: { project: projectRef }, signal });
    const apps = await api.appsList({ params: { project: project.id }, query: { limit: 100 }, signal });
    return { project, apps: apps.items };
  }, [projectRef]);
  const project = data.data?.project;
  const apps = data.data?.apps;
  return (
    <Shell nav="Overview" project={project} title={project?.name ?? "Project"}>
      {data.error && <ProblemNote problem={data.error} className="mb-4" />}
      {!project || !apps ? data.loading && <Skeleton rows={4} /> : (
        <>
          <div className="page-head">
            <div>
              <h1 className="h1">{project.name}</h1>
              <p className="lede"><span className="mono">{project.slug}</span> · created {agoInline(project.createdAt)} <Learn topic="projects" /></p>
            </div>
            <div className="btn-row"><Link className="btn btn-primary" to={`/new?project=${encodeURIComponent(project.slug)}`}><Icon name="plus" />Add App</Link></div>
          </div>
          {apps.length === 0 ? (
            <div className="card"><div className="card-body stack-4">
              <div><div className="medium">No apps yet</div><div className="fg-2">Deploy a folder and the app is created with it, or add one and connect GitHub.</div></div>
              <Cmd prompt text={`${brand.cliCommand} deploy --project ${project.slug} --app web --create`} />
            </div></div>
          ) : apps.map((app) => <div key={app.id} className="stack-4 mb-4"><AppSection project={project} app={app} heading={apps.length > 1} /></div>)}
          <Connected project={project} />
        </>
      )}
    </Shell>
  );
}
