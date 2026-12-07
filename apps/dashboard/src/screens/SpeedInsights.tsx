import { useState } from "react";
import { insightsDevices, insightsRanges, type InsightsFigures, type InsightsRange } from "@onenomad/schema/entities/insights";
import { ratingOf, scoreRating, thresholds, vitals, type Rating, type Vital } from "@onenomad/schema/insights/score";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { formatCount, formatVital, insightsCharts, vitalLong, vitalName } from "../chart.ts";
import { Link } from "../router.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { Cmd, Learn, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { Pickers, type Env } from "./Observability.tsx";
import { useAppScope } from "./parts.tsx";
import { Charts } from "./UsageCharts.tsx";

// Task 9.4: what visitors' browsers measured (insightsOverview, insightsApp) and the per-app switch (insightsSet). The thresholds and the score come from the
// schema package (insights/score.ts), the same ones the server rates with. The account page is every project; an app's tab is one app by route.

type Device = "all" | (typeof insightsDevices)[number];
const deviceLabel: Record<Device, string> = { all: "All", desktop: "Desktop", mobile: "Mobile" };
const rangeLabel: Record<InsightsRange, string> = { "1d": "today", "7d": "last 7 days", "30d": "last 30 days", "90d": "last 90 days" };
const ratingLabel: Record<Rating, string> = { good: "Good", "needs-improvement": "Needs improvement", poor: "Poor" };

function DevicePicker({ device, onDevice }: { device: Device; onDevice: (d: Device) => void }) {
  return (
    <div className="seg seg-text" role="group" aria-label="Device">
      {(Object.keys(deviceLabel) as Device[]).map((d) => <button key={d} type="button" aria-pressed={device === d} onClick={() => onDevice(d)}>{deviceLabel[d]}</button>)}
    </div>
  );
}

/** A value coloured by its rating, with the rating in words for anyone who cannot see the colour. */
function Rated({ rating, children }: { rating: Rating | null; children: string }) {
  return rating ? <span className="rating" data-r={rating}>{children}<span className="sr-only">, {ratingLabel[rating].toLowerCase()}</span></span> : <>{children}</>;
}
const vitalCell = (v: Vital, n: number | null) => (n === null ? "–" : <Rated rating={ratingOf(v, n)}>{formatVital(v, n)}</Rated>);
const scoreCell = (f: Pick<InsightsFigures, "score">) => (f.score === null ? "–" : <Rated rating={scoreRating(f.score)}>{String(f.score)}</Rated>);

/** The one script line, and the React component that renders the same line. */
function Install({ scriptTag }: { scriptTag: string }) {
  return (
    <div className="stack-3">
      <div className="fg-2">Add this line to the <span className="mono">{"<head>"}</span> of your pages, then deploy:</div>
      <Cmd text={scriptTag} />
      <div className="fg-2">In React or Next.js, install <span className="mono">@onenomad/insights</span> and render the component once, in the root layout. It renders that same line.</div>
      <Cmd multi text={'import { SpeedInsights } from "@onenomad/insights/react";\n\n<SpeedInsights />'} />
    </div>
  );
}

function VitalTiles({ f }: { f: InsightsFigures }) {
  const rating = f.score === null ? null : scoreRating(f.score);
  return (
    <div className="vital-grid">
      <div className="vital vital-score">
        <div className="fg-2">Real Experience Score</div>
        <div className="h2 num">{f.score === null ? "–" : <Rated rating={rating}>{String(f.score)}</Rated>}</div>
        <div className="fg-3 vital-note">{rating ? ratingLabel[rating] : "No page views"} · {formatCount(f.samples)} page views</div>
      </div>
      {vitals.map((v) => {
        const n = f[v];
        const t = thresholds[v];
        return (
          <div className="vital" key={v}>
            <div className="fg-2" title={vitalLong[v]}>{vitalName[v]}</div>
            <div className="h2 num">{n === null ? "–" : <Rated rating={ratingOf(v, n)}>{formatVital(v, n)}</Rated>}</div>
            <div className="fg-3 vital-note">{n === null ? "Not measured" : ratingLabel[ratingOf(v, n)]} · good up to {formatVital(v, t.good)}</div>
          </div>
        );
      })}
    </div>
  );
}

/** The 75th percentile, said once, under the figures. */
const P75 = () => <p className="fg-3 vital-foot">Each figure is the 75th percentile of what visitors' browsers measured: three in four page views were at least this good. The score weighs LCP, INP, CLS, FCP and TTFB from 0 to 100; 90 and up is good, 50 to 89 needs improvement, below 50 is poor.</p>;

const Figures = ({ f }: { f: InsightsFigures }) => (
  <>
    <td className="num">{formatCount(f.samples)}</td>
    <td className="num">{scoreCell(f)}</td>
    {(["fcp", "lcp", "inp", "cls"] as const).map((v) => <td className="num" key={v}>{vitalCell(v, f[v])}</td>)}
  </>
);

export function SpeedInsights() {
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<InsightsRange>("7d");
  const [device, setDevice] = useState<Device>("all");
  const o = useLoad((signal) => api.insightsOverview({ query: { range, environment: env, device }, signal }), [range, env, device]);
  useWhile(true, o.reload, 60_000);
  const d = o.data;
  return (
    <Shell nav="Speed Insights" title="Speed Insights">
      <div className="page-head">
        <div><h1 className="h1">Speed Insights</h1><p className="lede">How fast your pages are for real visitors. <Learn topic="speedInsights" /></p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={insightsRanges} onRange={setRange}><DevicePicker device={device} onDevice={setDevice} /></Pickers>
      </div>
      {o.error && <ProblemNote problem={o.error} className="mb-4" />}
      {!d ? o.loading && <Skeleton rows={3} /> : d.projects.length === 0 ? (
        <div className="card"><div className="card-body stack-4">
          <div className="medium">{d.enabledApps === 0 ? "Speed Insights is off for every app" : "No page views yet"}</div>
          <div className="fg-2">
            {d.enabledApps === 0
              ? "Open an app, choose its Speed Insights tab and turn it on. It is off until you do, and nothing is measured before."
              : `No page views were reported in the ${rangeLabel[range]}${env === "production" ? " in production" : ""}${device === "all" ? "" : ` on ${device}`}. Figures appear a few minutes after the first visit to a page that carries the script. Open an app's Speed Insights tab for the one line to add.`}
          </div>
        </div></div>
      ) : (
        <section className="card" aria-labelledby="si-projects">
          <div className="card-head"><h2 className="card-title" id="si-projects">Projects</h2></div>
          <div className="obs-scroll"><table className="obs-table">
            <thead><tr><th scope="col">Project</th><th scope="col">Page views</th><th scope="col">RES</th><th scope="col">FCP</th><th scope="col">LCP</th><th scope="col">INP</th><th scope="col">CLS</th></tr></thead>
            <tbody>{d.projects.flatMap((p) => [
              <tr key={p.projectId}><th scope="row"><Link className="row-title" to={projectPath({ slug: p.projectSlug })}>{p.projectName}</Link></th><Figures f={p} /></tr>,
              ...p.apps.map((a) => <tr key={`${p.projectId}/${a.appSlug}`} className="obs-sub"><th scope="row"><Link className="mono" to={`${appPath({ slug: p.projectSlug }, { slug: a.appSlug })}/speed-insights`}>{a.appName}</Link></th><Figures f={a} /></tr>),
            ])}</tbody>
          </table></div>
          <div className="card-foot"><P75 /></div>
        </section>
      )}
    </Shell>
  );
}

function Switch({ enabled, saving, onChange }: { enabled: boolean; saving: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="choice-row" htmlFor="si-switch">
      <span className="choice-text">
        <span className="settings-title">Speed Insights</span>
        <span className="help">{enabled ? "On. Every address of this app sends its page-speed reports to this server. Turning it off removes that route and refuses reports; what was kept stays until it expires (90 days)." : "Off. Turning it on sends /_basecamp/insights/* on every address of this app (its own, previews and custom domains) to this server. A developer or higher can change it."}</span>
      </span>
      <input className="switch" id="si-switch" type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export function AppSpeedInsights({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<InsightsRange>("7d");
  const [device, setDevice] = useState<Device>("all");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const m = useLoad((signal) => api.insightsApp({ params: { project: projectRef, app: appRef }, query: { range, environment: env, device }, signal }), [projectRef, appRef, range, env, device]);
  useWhile(true, m.reload, 60_000);
  const { project, app } = scope.data ?? {};
  const d = m.data;

  const turn = async (enabled: boolean) => {
    setSaving(true);
    setProblem(null);
    try {
      await api.insightsSet({ params: { project: projectRef, app: appRef }, body: { enabled } });
      toast(`Speed Insights is ${enabled ? "on" : "off"}.`);
      m.reload();
    } catch (e) { setProblem(problemOf(e)); }
    setSaving(false);
  };

  const body = !d || !app ? (m.loading || scope.loading) && <Skeleton rows={3} /> : !d.enabled ? (
    <div className="stack-4">
      <section className="card"><Switch enabled={false} saving={saving} onChange={(on) => void turn(on)} /></section>
      <section className="card" aria-labelledby="si-how"><div className="card-body stack-3">
        <h2 className="settings-title" id="si-how">How to turn it on</h2>
        <ol className="si-steps stack-3">
          <li>Turn the switch above on. Nothing is measured until you do.</li>
          <li><Install scriptTag={d.scriptTag} /></li>
          <li>Visit the app. Figures appear within a few minutes.</li>
        </ol>
        <p className="fg-3">No cookie is set and nothing that identifies a visitor is kept: only the route, the device class and the numbers. Reports go to this server on the app's own address, never to a third party.</p>
      </div></section>
    </div>
  ) : d.totals.samples === 0 ? (
    <div className="stack-4">
      <section className="card"><div className="card-body stack-4">
        <div className="medium">No page views yet{env === "production" ? " in production" : ""}</div>
        <div className="fg-2">Speed Insights is on, but nothing was reported in the {rangeLabel[range]}{device === "all" ? "" : ` on ${device}`}. Figures appear a few minutes after the first visit to a page that carries the line below. Pages that were deployed before this was turned on need a new deploy.</div>
        <Install scriptTag={d.scriptTag} />
      </div></section>
      <section className="card"><Switch enabled saving={saving} onChange={(on) => void turn(on)} /></section>
    </div>
  ) : (
    <div className="stack-4">
      <section className="card" aria-label="Real Experience Score and Core Web Vitals"><div className="card-body">
        <VitalTiles f={d.totals} />
        <Charts specs={insightsCharts(d)} rangeText={rangeLabel[range]} withDay resolution="day" />
        <P75 />
      </div></section>
      <section className="card" aria-labelledby="si-routes">
        <div className="card-head"><h2 className="card-title" id="si-routes">Routes</h2></div>
        <div className="obs-scroll"><table className="obs-table">
          <thead><tr><th scope="col">Route</th><th scope="col">Page views</th><th scope="col">RES</th><th scope="col">FCP</th><th scope="col">LCP</th><th scope="col">INP</th><th scope="col">CLS</th><th scope="col">TTFB</th></tr></thead>
          <tbody>{d.routes.map((r) => (
            <tr key={r.route}>
              <th scope="row" className="mono" title={r.route}>{r.route}</th>
              <td className="num">{formatCount(r.samples)}</td>
              <td className="num">{scoreCell(r)}</td>
              {(["fcp", "lcp", "inp", "cls", "ttfb"] as const).map((v) => <td className="num" key={v}>{vitalCell(v, r[v])}</td>)}
            </tr>
          ))}</tbody>
        </table></div>
      </section>
      <section className="card"><Switch enabled saving={saving} onChange={(on) => void turn(on)} /></section>
    </div>
  );

  return (
    <Shell nav="Speed Insights" project={project} app={app} title="Speed Insights">
      <div className="page-head">
        <div><h1 className="h1">Speed Insights</h1><p className="lede">How fast this app's pages are for real visitors. <Learn topic="speedInsights" /></p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={insightsRanges} onRange={setRange}><DevicePicker device={device} onDevice={setDevice} /></Pickers>
      </div>
      {(scope.error || m.error || problem) && <ProblemNote problem={(problem ?? scope.error ?? m.error)!} className="mb-4" />}
      {body}
    </Shell>
  );
}
