import { useState, type ReactNode } from "react";
import { metricsRanges, type MetricsRange, type MetricsTotals, type Uptime } from "@onenomad/schema/entities/metrics";
import { api, useLoad } from "../api.ts";
import { formatCount, formatMs, formatRate, formatUptime, metricsCharts, overviewCharts } from "../chart.ts";
import { bytes } from "../data.ts";
import { span } from "../format.ts";
import { Link } from "../router.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { ProblemNote, Skeleton, Status } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { useAppScope } from "./parts.tsx";
import { Charts } from "./UsageCharts.tsx";

// Task 9.2: what Caddy saw (metricsOverview, metricsApp), drawn with the Usage page's charts. The account page is the whole install by project;
// an app's tab is one app by route. The proxy's totals are by the minute for 6 hours and less, by the hour or 6 hours beyond.

export type Env = "production" | "preview" | "all";
const envLabel: Record<Env, string> = { production: "Production", preview: "Preview", all: "All environments" };
const rangeLabel: Record<MetricsRange, string> = { "1h": "last hour", "6h": "last 6 hours", "24h": "last 24 hours", "7d": "last 7 days", "30d": "last 30 days" };
const resolutionOf = (stepSeconds: number) => (stepSeconds === 60 ? "minute" : stepSeconds === 3600 ? "hour" : "6 hours");

/** The environment and time-range pickers; Speed Insights uses them too, with its own ranges. */
export function Pickers<R extends string>({ env, onEnv, range, ranges, onRange, children }: { env: Env; onEnv: (e: Env) => void; range: R; ranges: readonly R[]; onRange: (r: R) => void; children?: ReactNode }) {
  return (
    <div className="row gap-2">
      {children}
      <div className="select">
        <select aria-label="Environment" value={env} onChange={(e) => onEnv(e.target.value as Env)}>
          {(Object.keys(envLabel) as Env[]).map((e) => <option key={e} value={e}>{envLabel[e]}</option>)}
        </select>
      </div>
      <div className="seg seg-text" role="group" aria-label="Time range">
        {ranges.map((r) => <button key={r} type="button" aria-pressed={range === r} onClick={() => onRange(r)}>{r}</button>)}
      </div>
    </div>
  );
}

export function Stat({ label, value }: { label: string; value: string }) {
  return <div><div className="fg-2">{label}</div><div className="h2 num">{value}</div></div>;
}

const Totals = ({ t, withLatency }: { t: MetricsTotals; withLatency: boolean }) => (
  <div className="obs-stats">
    <Stat label="Requests" value={formatCount(t.requests)} />
    <Stat label="5xx rate" value={formatRate(t.errorRate * 100)} />
    {withLatency && <Stat label="Latency p50" value={t.p50Ms === null ? "–" : formatMs(t.p50Ms)} />}
    {withLatency && <Stat label="Latency p95" value={t.p95Ms === null ? "–" : formatMs(t.p95Ms)} />}
    <Stat label="Bandwidth out" value={bytes(t.bytesOut)} />
  </div>
);

/** What a page with no requests says: a new install has no traffic yet, and one upgraded from before the metrics may not have the access log. */
function Empty({ env }: { env: Env }) {
  return (
    <div className="card"><div className="card-body stack-4">
      <div className="medium">No requests yet{env === "production" ? " in production" : ""}</div>
      <div className="fg-2">
        Requests are counted from the proxy's access log, a minute or so after they happen. Open one of your apps at its address and they appear here.
        If the apps have had traffic and this stays empty on an install that was upgraded from before request metrics, run the install script's upgrade again: it turns the access log on and restarts the proxy and the server together. No address, user agent or query string is kept; the stored figures are counts and times by route. The proxy's log file keeps paths as visitors sent them for about two days, so an app should not put secrets or personal data in its paths.
      </div>
    </div></div>
  );
}

/** What the app-down monitor recorded (metricsUptime): each app with a live production version, and its outages. Production only, whatever the environment picker says. */
function UptimeCards({ u, rangeText }: { u: Uptime; rangeText: string }) {
  if (u.apps.length === 0) return null; // nothing is live, so nothing is watched
  const name = (x: { projectSlug: string; projectName: string; appSlug: string; appName: string }) => <Link className="row-title" to={appPath({ slug: x.projectSlug }, { slug: x.appSlug })}>{x.projectName} / {x.appName}</Link>;
  const when = (iso: string) => new Date(iso).toLocaleString();
  return (
    <>
      <section className="card" aria-labelledby="obs-uptime">
        <div className="card-head"><h2 className="card-title" id="obs-uptime">Uptime</h2><span className="fg-2">Production, {rangeText}</span></div>
        <div className="obs-scroll"><table className="obs-table">
          <thead><tr><th scope="col">App</th><th scope="col">Now</th><th scope="col">Uptime</th><th scope="col">Incidents</th><th scope="col">Time down</th></tr></thead>
          <tbody>{u.apps.map((a) => (
            <tr key={a.appId}>
              <th scope="row">{name(a)}</th>
              <td><Status status={a.downSince ? "down" : "up"} /></td>
              <td className="num medium" title={`Since ${when(a.since)}`}>{formatUptime(a.uptime)}</td>
              <td className="num">{a.incidents}</td>
              <td className="num">{a.downSeconds ? span(a.downSeconds * 1000) : "–"}</td>
            </tr>
          ))}</tbody>
        </table></div>
        <div className="card-foot"><span>Each app's health path is checked once a minute. An incident begins at the third failed check in a row, so anything shorter is not counted.</span></div>
      </section>
      <section className="card" aria-labelledby="obs-incidents">
        <div className="card-head"><h2 className="card-title" id="obs-incidents">Incidents</h2></div>
        {u.incidents.length === 0 ? <div className="card-body fg-2">No incidents in the {rangeText}.</div> : (
          <div className="obs-scroll"><table className="obs-table">
            <thead><tr><th scope="col">App</th><th scope="col">Began</th><th scope="col">Ended</th><th scope="col">Lasted</th><th scope="col">Restarted</th></tr></thead>
            <tbody>{u.incidents.map((i) => (
              <tr key={`${i.appId} ${i.startedAt}`}>
                <th scope="row">{name(i)}</th>
                <td>{when(i.startedAt)}</td>
                <td>{i.endedAt ? when(i.endedAt) : <Status status="down" />}</td>
                <td className="num">{span(i.seconds * 1000)}{i.endedAt ? "" : " so far"}</td>
                <td>{i.restarted ? "Yes" : "No"}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </section>
    </>
  );
}

const Rate = ({ n, errors }: { n: number; errors: number }) => <>{n ? formatRate((errors / n) * 100) : "–"}</>;

export function Observability() {
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<MetricsRange>("24h");
  const m = useLoad((signal) => api.metricsOverview({ query: { range, environment: env }, signal }), [range, env]);
  useWhile(true, m.reload, 60_000);
  const up = useLoad((signal) => api.metricsUptime({ query: { range }, signal }), [range]);
  useWhile(true, up.reload, 60_000);
  const d = m.data;
  return (
    <Shell nav="Observability" title="Observability">
      <div className="page-head">
        <div><h1 className="h1">Observability</h1><p className="lede">Whether your apps answered, and the requests to them as the proxy saw them.</p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={metricsRanges} onRange={setRange} />
      </div>
      {(m.error ?? up.error) && <ProblemNote problem={(m.error ?? up.error)!} className="mb-4" />}
      <div className="stack-4">
        {up.data && <UptimeCards u={up.data} rangeText={rangeLabel[range]} />}
        {!d ? m.loading && <Skeleton rows={3} /> : d.totals.requests === 0 ? <Empty env={env} /> : (
        <>
          <section className="card" aria-label="Requests over time"><div className="card-body">
            <Totals t={d.totals} withLatency={false} />
            <Charts specs={overviewCharts(d)} rangeText={rangeLabel[range]} withDay={range === "7d" || range === "30d"} resolution={resolutionOf(d.stepSeconds)} />
          </div></section>
          <section className="card" aria-labelledby="obs-projects">
            <div className="card-head"><h2 className="card-title" id="obs-projects">Projects</h2></div>
            <div className="obs-scroll"><table className="obs-table">
              <thead><tr><th scope="col">Project</th><th scope="col">Requests</th><th scope="col">5xx</th><th scope="col">5xx rate</th><th scope="col">p95</th><th scope="col">Bandwidth out</th></tr></thead>
              <tbody>{d.projects.map((p) => (
                <tr key={p.projectId}>
                  <th scope="row"><Link className="row-title" to={projectPath({ slug: p.projectSlug })}>{p.projectName}</Link></th>
                  <td className="num">{formatCount(p.totals.requests)}</td>
                  <td className="num">{formatCount(p.totals.status5xx)}</td>
                  <td className="num"><Rate n={p.totals.requests} errors={p.totals.status5xx} /></td>
                  <td className="num">{p.totals.p95Ms === null ? "–" : formatMs(p.totals.p95Ms)}</td>
                  <td className="num">{bytes(p.totals.bytesOut)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </section>
        </>
        )}
      </div>
    </Shell>
  );
}

const RouteTable = ({ title, rows, by }: { title: string; rows: { route: string; requests: number; p95Ms: number | null; status5xx: number }[]; by: "requests" | "p95" }) => (
  <section className="card" aria-label={title}>
    <div className="card-head"><h2 className="card-title">{title}</h2></div>
    <div className="obs-scroll"><table className="obs-table">
      <thead><tr><th scope="col">Route</th><th scope="col">Requests</th><th scope="col">5xx</th><th scope="col">p95</th></tr></thead>
      <tbody>{rows.map((r) => (
        <tr key={r.route}>
          <th scope="row" className="mono" title={r.route}>{r.route}</th>
          <td className={`num${by === "requests" ? " medium" : ""}`}>{formatCount(r.requests)}</td>
          <td className="num">{formatCount(r.status5xx)}</td>
          <td className={`num${by === "p95" ? " medium" : ""}`}>{r.p95Ms === null ? "–" : formatMs(r.p95Ms)}</td>
        </tr>
      ))}</tbody>
    </table></div>
  </section>
);

export function AppObservability({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<MetricsRange>("24h");
  const m = useLoad((signal) => api.metricsApp({ params: { project: projectRef, app: appRef }, query: { range, environment: env }, signal }), [projectRef, appRef, range, env]);
  useWhile(true, m.reload, 60_000);
  const { project, app } = scope.data ?? {};
  const d = m.data;
  const logs = (since: string) => `${project && app ? appPath(project, app) : ""}/logs?since=${encodeURIComponent(since)}`;
  const busiest = d?.points.reduce<(typeof d.points)[number] | undefined>((a, p) => (!a || p.requests > a.requests ? p : a), undefined);
  const slowest = d ? d.routes.filter((r) => r.p95Ms !== null).sort((a, b) => b.p95Ms! - a.p95Ms!).slice(0, 10) : [];
  return (
    <Shell nav="Observability" project={project} app={app} title="Observability">
      <div className="page-head">
        <div><h1 className="h1">Observability</h1><p className="lede">Requests to this app, as the proxy saw them.</p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={metricsRanges} onRange={setRange} />
      </div>
      {(scope.error || m.error) && <ProblemNote problem={(scope.error ?? m.error)!} className="mb-4" />}
      {!d || !app ? (m.loading || scope.loading) && <Skeleton rows={3} /> : d.totals.requests === 0 ? <Empty env={env} /> : (
        <div className="stack-4">
          <section className="card" aria-label="Requests over time"><div className="card-body">
            <Totals t={d.totals} withLatency />
            <Charts specs={metricsCharts(d)} rangeText={rangeLabel[range]} withDay={range === "7d" || range === "30d"} resolution={resolutionOf(d.stepSeconds)} />
          </div>
          <div className="card-foot">
            <span>{busiest ? <>Busiest {resolutionOf(d.stepSeconds)}: {formatCount(busiest.requests)} requests at {new Date(busiest.time).toLocaleString()}.</> : null}</span>
            <span className="row gap-2">
              {busiest && <Link className="btn" to={logs(busiest.time)}>Logs at That Time</Link>}
              <Link className="btn" to={logs(d.from)}>Logs From {new Date(d.from).toLocaleString()}</Link>
            </span>
          </div></section>
          <RouteTable title="Top routes" rows={d.routes.slice(0, 10)} by="requests" />
          <RouteTable title="Slowest routes" rows={slowest} by="p95" />
        </div>
      )}
    </Shell>
  );
}
