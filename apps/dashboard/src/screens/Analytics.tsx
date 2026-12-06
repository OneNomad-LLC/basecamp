import { useState, type CSSProperties, type ReactNode } from "react";
import { analyticsFilterKeys, type Analytics as AnalyticsValue, type AnalyticsFigures, type AnalyticsFilterKey } from "@onenomad/schema/entities/analytics";
import { insightsRanges, type InsightsRange } from "@onenomad/schema/entities/insights";
import { api, useLoad } from "../api.ts";
import { analyticsCharts, formatCount } from "../chart.ts";
import { Link } from "../router.tsx";
import { appPath, projectPath, Shell } from "../shell.tsx";
import { Cmd, Icon, Learn, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { CountryCredit } from "./FirewallRules.tsx";
import { Pickers, Stat, type Env } from "./Observability.tsx";
import { PlanDialog, useAppScope } from "./parts.tsx";
import { Charts } from "./UsageCharts.tsx";

// Task 10.7: Web Analytics (analyticsOverview, analyticsApp, analyticsSet). The account page is every project; an app's tab is one app by route, where each list
// is also a filter for the rest: a click on a value sends it as the query's filter (analyticsFilterKeys), and the bar above the figures shows each one with a way to clear it.

const rangeLabel: Record<InsightsRange, string> = { "1d": "today", "7d": "last 7 days", "30d": "last 30 days", "90d": "last 90 days" };
const pct = (n: number | null): string => (n === null ? "–" : `${Math.round(n * 1000) / 10}%`);

type Filters = Partial<Record<AnalyticsFilterKey, string>>;
const filterLabel: Record<AnalyticsFilterKey, string> = { page: "Page", referrer: "Referrer", utmSource: "UTM source", utmMedium: "UTM medium", utmCampaign: "UTM campaign", country: "Country", device: "Device", browser: "Browser", os: "OS" };
/** The API's `null` value stands for no referrer or an unknown country; as a filter it is the empty string. */
const nullLabel: Partial<Record<AnalyticsFilterKey, string>> = { referrer: "Direct", country: "Unknown" };

function countryName(code: string): string {
  try { return new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? code; } catch { return code; }
}
const valueLabel = (key: AnalyticsFilterKey, value: string | null): string =>
  value === null || value === "" ? (nullLabel[key] ?? "None") : key === "country" ? countryName(value) : value;

type Tab = { label: string; key: AnalyticsFilterKey; rows: AnalyticsValue["pages"] };

function FilterBar({ filters, onClear, onClearAll }: { filters: Filters; onClear: (k: AnalyticsFilterKey) => void; onClearAll: () => void }) {
  const active = analyticsFilterKeys.filter((k) => filters[k] !== undefined);
  if (active.length === 0) return <p className="help an-hint">Click a value in any list to filter everything else by it.</p>;
  return (
    <div className="an-filters" role="group" aria-label="Filters">
      {active.map((k) => {
        const text = valueLabel(k, filters[k]!);
        return (
          <button key={k} type="button" className="pill pill-filter" aria-label={`Remove filter ${filterLabel[k]}: ${text}`} onClick={() => onClear(k)}>
            <span>{filterLabel[k]}</span><b>{text}</b><Icon name="x" className="icon-sm" />
          </button>
        );
      })}
      <button type="button" className="btn btn-sm" onClick={onClearAll}>Clear all</button>
    </div>
  );
}

function TopCard({ id, title, tabs, filters, onPick, foot }: { id: string; title: string; tabs: Tab[]; filters: Filters; onPick: (k: AnalyticsFilterKey, v: string) => void; foot?: ReactNode }) {
  const [at, setAt] = useState(0);
  const tab = tabs[at] ?? tabs[0]!;
  const max = Math.max(1, ...tab.rows.map((r) => r.pageViews));
  return (
    <section className="card" aria-labelledby={id}>
      <div className="card-head">
        <h2 className="card-title" id={id}>{title}</h2>
        {tabs.length > 1 && (
          <div className="seg seg-text" role="group" aria-label={`${title} by`}>
            {tabs.map((t, i) => <button key={t.key} type="button" aria-pressed={at === i} onClick={() => setAt(i)}>{t.label}</button>)}
          </div>
        )}
      </div>
      {tab.rows.length === 0 ? <div className="card-body fg-2">Nothing in this range.</div> : (
        <div className="obs-scroll"><table className="obs-table an-table">
          <thead><tr><th scope="col">{tab.label}</th><th scope="col">Visitors</th><th scope="col">Views</th><th scope="col">Bounce</th></tr></thead>
          <tbody>{tab.rows.map((r) => {
            // Only a referrer or a country can be filtered for "none"; any other empty value has no filter to name it.
            const pickable = r.value !== null || tab.key === "referrer" || tab.key === "country";
            const value = r.value ?? "";
            const on = filters[tab.key] === value && filters[tab.key] !== undefined;
            const text = valueLabel(tab.key, r.value);
            return (
              <tr key={r.value ?? "\u0000"} className="an-row" data-on={on || undefined} style={{ "--share": `${Math.round((r.pageViews / max) * 100)}%` } as CSSProperties}>
                <th scope="row" title={text}>{pickable
                  ? <button type="button" className="an-pick" aria-pressed={on} onClick={() => onPick(tab.key, value)}><span className="an-label">{text}</span></button>
                  : <span className="an-label">{text}</span>}</th>
                <td className="num">{formatCount(r.visitors)}</td>
                <td className="num">{formatCount(r.pageViews)}</td>
                <td className="num">{pct(r.bounceRate)}</td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
      {foot && <div className="card-foot">{foot}</div>}
    </section>
  );
}

function Totals({ t }: { t: AnalyticsFigures }) {
  return (
    <div className="obs-stats">
      <Stat label="Visitors" value={formatCount(t.visitors)} />
      <Stat label="Page views" value={formatCount(t.pageViews)} />
      <Stat label="Bounce rate" value={pct(t.bounceRate)} />
    </div>
  );
}

/** What to do when it is off, or on and quiet: the switch is a separate card, and the tag is the one Speed Insights uses. */
function Install({ scriptTag }: { scriptTag: string }) {
  return (
    <div className="stack-3">
      <div className="fg-2">Add this line to the <span className="mono">{"<head>"}</span> of your pages, then deploy. It is the same line Speed Insights uses, and one switch does not turn on the other:</div>
      <Cmd text={scriptTag} />
      <div className="fg-2">In React or Next.js, install <span className="mono">@onenomad/insights</span> and render the component once, in the root layout. It also counts client-side navigations.</div>
      <Cmd multi text={'import { SpeedInsights } from "@onenomad/insights/react";\n\n<SpeedInsights />'} />
    </div>
  );
}

/** The plain banner for a read that failed with nothing to show: the red note above it says why. */
function Unavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="card"><div className="card-body stack-3">
      <div className="medium">Web Analytics is unavailable</div>
      <div className="fg-2">The figures could not be read just now. Nothing was lost: page views already counted are kept.</div>
      <div><button className="btn" type="button" onClick={onRetry}><Icon name="refresh-cw" />Try Again</button></div>
    </div></section>
  );
}

export function Analytics() {
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<InsightsRange>("7d");
  const o = useLoad((signal) => api.analyticsOverview({ query: { range, environment: env }, signal }), [range, env]);
  useWhile(true, o.reload, 60_000);
  const d = o.data;
  return (
    <Shell nav="Web Analytics" title="Web Analytics">
      <div className="page-head">
        <div><h1 className="h1">Web Analytics</h1><p className="lede">Who visits your apps, counted by this server with no cookie. <Learn topic="analytics" /></p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={insightsRanges} onRange={setRange} />
      </div>
      {o.error && <ProblemNote problem={o.error} className="mb-4" />}
      {!d ? (o.loading ? <Skeleton rows={3} /> : o.error && <Unavailable onRetry={o.reload} />) : d.totals.pageViews === 0 ? (
        <div className="card"><div className="card-body stack-4">
          <div className="medium">{d.enabledApps === 0 ? "Web Analytics is off for every app" : "No page views yet"}</div>
          <div className="fg-2">
            {d.enabledApps === 0
              ? "Open an app, choose its Web Analytics tab and turn it on. It is off until you do, and nothing is counted before."
              : `No page views were counted in the ${rangeLabel[range]}${env === "production" ? " in production" : ""}. Figures appear a few minutes after the first visit to a page that carries the script. Open an app's Web Analytics tab for the one line to add.`}
          </div>
        </div></div>
      ) : (
        <div className="stack-4">
          <section className="card" aria-label="Visitors, page views and bounce rate"><div className="card-body">
            <Totals t={d.totals} />
            <Charts specs={analyticsCharts({ from: d.from, to: d.to, granularity: "day", series: d.series })} rangeText={rangeLabel[range]} withDay resolution="day" />
          </div></section>
          <section className="card" aria-labelledby="an-projects">
            <div className="card-head"><h2 className="card-title" id="an-projects">Projects</h2></div>
            <div className="obs-scroll"><table className="obs-table">
              <thead><tr><th scope="col">Project</th><th scope="col">Visitors</th><th scope="col">Page views</th><th scope="col">Bounce rate</th></tr></thead>
              <tbody>{d.projects.flatMap((p) => [
                <tr key={p.projectId}><th scope="row"><Link className="row-title" to={projectPath({ slug: p.projectSlug })}>{p.projectName}</Link></th><td className="num">{formatCount(p.visitors)}</td><td className="num">{formatCount(p.pageViews)}</td><td className="num">{pct(p.bounceRate)}</td></tr>,
                ...p.apps.map((a) => <tr key={`${p.projectId}/${a.appSlug}`} className="obs-sub"><th scope="row"><Link className="mono" to={`${appPath({ slug: p.projectSlug }, { slug: a.appSlug })}/analytics`}>{a.appName}</Link></th><td className="num">{formatCount(a.visitors)}</td><td className="num">{formatCount(a.pageViews)}</td><td className="num">{pct(a.bounceRate)}</td></tr>),
              ])}</tbody>
            </table></div>
            <div className="card-foot"><p className="help">Visitors are counted once a day: over several days they add up, so someone who comes back on three days is three visitors.</p></div>
          </section>
        </div>
      )}
    </Shell>
  );
}

function Switch({ enabled, onChange }: { enabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="choice-row" htmlFor="an-switch">
      <span className="choice-text">
        <span className="settings-title">Web Analytics</span>
        <span className="help">{enabled ? "On. Every address of this app (its own, previews and custom domains) sends page views to this server. Turning it off refuses them; what was kept stays until it expires (90 days)." : "Off. Turning it on takes page views from every address of this app (its own, previews and custom domains). A developer or higher can change it."}</span>
      </span>
      <input className="switch" id="an-switch" type="checkbox" role="switch" checked={enabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export function AppAnalytics({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [env, setEnv] = useState<Env>("production");
  const [range, setRange] = useState<InsightsRange>("7d");
  const [filters, setFilters] = useState<Filters>({});
  const [planning, setPlanning] = useState<boolean | null>(null);
  const params = { project: projectRef, app: appRef };
  const m = useLoad((signal) => api.analyticsApp({ params, query: { range, environment: env, limit: 10, ...filters }, signal }), [projectRef, appRef, range, env, JSON.stringify(filters)]);
  useWhile(true, m.reload, 60_000);
  const { project, app } = scope.data ?? {};
  const d = m.data;
  const filtered = Object.keys(filters).length > 0;
  const pick = (k: AnalyticsFilterKey, v: string) => setFilters((f) => { const { [k]: was, ...rest } = f; return was === v ? rest : { ...f, [k]: v }; });
  const clear = (k: AnalyticsFilterKey) => setFilters((f) => Object.fromEntries(Object.entries(f).filter(([key]) => key !== k)));
  const summed = filtered && (["page", "referrer", "utmSource", "utmMedium", "utmCampaign"] as const).some((k) => filters[k] !== undefined);

  const switchCard = (enabled: boolean) => <section className="card"><Switch enabled={enabled} onChange={setPlanning} /></section>;
  const body = !d || !app ? (m.loading || scope.loading ? <Skeleton rows={3} /> : m.error && <Unavailable onRetry={m.reload} />) : !d.enabled ? (
    <div className="stack-4">
      {switchCard(false)}
      <section className="card" aria-labelledby="an-how"><div className="card-body stack-3">
        <h2 className="settings-title" id="an-how">How to turn it on</h2>
        <ol className="si-steps stack-3">
          <li>Turn the switch above on. Nothing is counted until you do.</li>
          <li><Install scriptTag={d.scriptTag} /></li>
          <li>Visit the app. Figures appear within a few minutes.</li>
        </ol>
        <p className="fg-3">No cookie is set. The visitor's address and browser are used to work out the country, the device and a one-day visitor id, and are never stored. Page views stay on this server.</p>
      </div></section>
    </div>
  ) : d.totals.pageViews === 0 && !filtered ? (
    <div className="stack-4">
      <section className="card"><div className="card-body stack-4">
        <div className="medium">No page views yet{env === "production" ? " in production" : ""}</div>
        <div className="fg-2">Web Analytics is on, but nothing was counted in the {rangeLabel[range]}. Figures appear a few minutes after the first visit to a page that carries the line below.</div>
        <Install scriptTag={d.scriptTag} />
      </div></section>
      {switchCard(true)}
    </div>
  ) : (
    <div className="stack-4">
      <FilterBar filters={filters} onClear={clear} onClearAll={() => setFilters({})} />
      {d.totals.pageViews === 0 ? (
        <section className="card"><div className="card-body fg-2">No page views match these filters in the {rangeLabel[range]}. Remove a filter above to widen it.</div></section>
      ) : (
        <>
          <section className="card" aria-label="Visitors, page views and bounce rate"><div className="card-body">
            <Totals t={d.totals} />
            <Charts specs={analyticsCharts(d)} rangeText={rangeLabel[range]} withDay={d.granularity === "day"} resolution={d.granularity} />
            {summed && <p className="fg-3 an-note">With a filter on a page, referrer or UTM value, visitors and bounce rate are the sums of the matching rows: a visitor who saw two matching pages counts for each.</p>}
          </div></section>
          <div className="an-grid">
            <TopCard id="an-pages" title="Pages" tabs={[{ label: "Page", key: "page", rows: d.pages }]} filters={filters} onPick={pick} />
            <TopCard id="an-referrers" title="Referrers" tabs={[{ label: "Referrer", key: "referrer", rows: d.referrers }]} filters={filters} onPick={pick} />
            <TopCard id="an-utm" title="UTM Parameters" filters={filters} onPick={pick}
              tabs={[{ label: "Source", key: "utmSource", rows: d.utmSources }, { label: "Medium", key: "utmMedium", rows: d.utmMediums }, { label: "Campaign", key: "utmCampaign", rows: d.utmCampaigns }]} />
            <TopCard id="an-countries" title="Countries" tabs={[{ label: "Country", key: "country", rows: d.countries }]} filters={filters} onPick={pick} foot={<CountryCredit />} />
            <TopCard id="an-devices" title="Devices" filters={filters} onPick={pick}
              tabs={[{ label: "Device", key: "device", rows: d.devices }, { label: "Browser", key: "browser", rows: d.browsers }, { label: "OS", key: "os", rows: d.systems }]} />
          </div>
        </>
      )}
      {switchCard(true)}
    </div>
  );

  return (
    <Shell nav="Web Analytics" project={project} app={app} title="Web Analytics">
      {planning !== null && (
        <PlanDialog title={planning ? "Turn On Web Analytics" : "Turn Off Web Analytics"} submitLabel={planning ? "Turn On" : "Turn Off"} busyLabel="Saving…" onClose={() => setPlanning(null)}
          lede={planning ? "The server will take page views from every address of this app. Nothing is counted before this." : "Page views will be refused. What was kept stays until it expires."}
          plan={(signal) => api.analyticsSet({ params, body: { enabled: planning }, dryRun: true, signal })}
          run={async () => { await api.analyticsSet({ params, body: { enabled: planning } }); toast(`Web Analytics is ${planning ? "on" : "off"}.`); setPlanning(null); m.reload(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Web Analytics</h1><p className="lede">Who visits this app, counted by this server with no cookie. <Learn topic="analytics" /></p></div>
        <Pickers env={env} onEnv={setEnv} range={range} ranges={insightsRanges} onRange={setRange} />
      </div>
      {(scope.error || m.error) && <ProblemNote problem={(scope.error ?? m.error)!} className="mb-4" />}
      {body}
    </Shell>
  );
}
