import { useState } from "react";
import { usageRanges, type UsageRange } from "@onenomad/schema/entities/usage";
import { api, useLoad } from "../api.ts";
import { appCharts, geometry, hostCharts, plot, summarise, tableOf, type ChartSpec } from "../chart.ts";
import { ProblemNote, Skeleton } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";

// F25: small line charts of CPU, memory, network and disk, drawn here as SVG with no chart library. Each has a sentence for a screen reader and the
// whole set has a table behind a "Show as a table" control. The server samples once a minute, so the screen looks again once a minute.

const rangeLabel: Record<UsageRange, string> = { "1h": "last hour", "24h": "last 24 hours", "7d": "last 7 days" };
const rangeShort: Record<UsageRange, string> = { "1h": "1 hour", "24h": "24 hours", "7d": "7 days" };

function Chart({ spec, rangeText }: { spec: ChartSpec; rangeText: string }) {
  const p = plot(spec);
  const main = spec.lines[0]!.values.filter((v): v is number => v !== null);
  const label = summarise(spec, rangeText);
  return (
    <figure className="usage-chart">
      <figcaption className="usage-head">
        <span className="medium">{spec.title}</span>
        <span className="fg-2 mono">{main.length ? spec.format(main.at(-1)!) : "–"}</span>
      </figcaption>
      <svg viewBox={`0 0 ${geometry.width} ${geometry.height}`} role="img" aria-label={label} className="usage-svg" preserveAspectRatio="none">
        {p.grid.map((g) => <line key={g.y} x1={geometry.left} x2={geometry.width - geometry.right} y1={g.y} y2={g.y} className="usage-grid" />)}
        {p.lines.map((l, i) => <path key={l.name} d={l.d} className={`usage-line usage-line-${l.dashed ? "limit" : i}`} />)}
      </svg>
      {p.empty ? <div className="usage-note fg-3">No data in this range.</div> : (
        <div className="usage-note fg-3">
          <span>Top of the scale {spec.format(p.yMax)}</span>
          {spec.lines.length > 1 && <span>{spec.lines.map((l) => l.name).join(" · ")}</span>}
        </div>
      )}
    </figure>
  );
}

/** The charts of a range with the table behind them. `rangeText` is "last hour"; `withDay` puts the weekday in the table's times. */
export function Charts({ specs, rangeText, withDay, resolution }: { specs: ChartSpec[]; rangeText: string; withDay: boolean; resolution: string }) {
  const table = tableOf(specs, withDay);
  return (
    <>
      <div className="usage-grid-wrap">{specs.map((s) => <Chart key={s.id} spec={s} rangeText={rangeText} />)}</div>
      {table.rows.length > 0 && (
        <details className="usage-table">
          <summary>Show as a table</summary>
          <div className="usage-table-scroll">
            <table>
              <caption className="sr-only">Over the {rangeText}, one row per {resolution}, at most 24 rows</caption>
              <thead><tr>{table.head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
              <tbody>{table.rows.map((r) => <tr key={r[0]}>{r.map((c, i) => (i === 0 ? <th key={i} scope="row">{c}</th> : <td key={i} className="mono">{c}</td>))}</tr>)}</tbody>
            </table>
          </div>
        </details>
      )}
    </>
  );
}

function RangeChoice({ range, onChange }: { range: UsageRange; onChange: (r: UsageRange) => void }) {
  return (
    <div className="seg seg-text" role="group" aria-label="Time range">
      {usageRanges.map((r) => <button key={r} type="button" aria-pressed={range === r} onClick={() => onChange(r)}>{rangeShort[r]}</button>)}
    </div>
  );
}

/** The app's Overview: production by default, or every environment. */
export function UsageSection({ project, app }: { project: string; app: string }) {
  const [range, setRange] = useState<UsageRange>("1h");
  const [all, setAll] = useState(false);
  const usage = useLoad((signal) => api.usageApp({ params: { project, app }, query: { range, ...(all ? { environment: "all" } : {}) }, signal }), [project, app, range, all]);
  useWhile(true, usage.reload, 60_000);
  const u = usage.data;
  return (
    <section className="section" aria-labelledby="usage-title">
      <div className="section-head">
        <h2 className="h2" id="usage-title">Usage</h2>
        <div className="card-actions">
          <label className="usage-all"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Include previews</label>
          <RangeChoice range={range} onChange={setRange} />
        </div>
      </div>
      {usage.error && <ProblemNote problem={usage.error} className="mb-4" />}
      {!u ? usage.loading && <Skeleton rows={2} /> : (
        <div className="card"><div className="card-body">
          {u.points.length === 0
            ? <div className="fg-2">No usage yet. It is measured once a minute while the app is running{all ? "" : " in production"}.</div>
            : <Charts specs={appCharts(u)} rangeText={rangeLabel[range]} withDay={range === "7d"} resolution={u.resolution} />}
        </div></div>
      )}
    </section>
  );
}

/** Settings, for the owner: the server's own CPU, memory and free disk. */
export function HostUsageCard() {
  const [range, setRange] = useState<UsageRange>("1h");
  const usage = useLoad((signal) => api.usageHost({ query: { range }, signal }), [range]);
  useWhile(true, usage.reload, 60_000);
  const u = usage.data;
  return (
    <section className="card" aria-labelledby="host-usage-title">
      <div className="card-head">
        <h2 className="card-title" id="host-usage-title">Server Usage</h2>
        <div className="card-actions"><RangeChoice range={range} onChange={setRange} /></div>
      </div>
      <div className="card-body">
        {usage.error && <ProblemNote problem={usage.error} className="mb-4" />}
        {!u ? usage.loading && <Skeleton rows={2} /> : u.points.length === 0
          ? <div className="fg-2">No measurements yet. The server is measured once a minute.</div>
          : <Charts specs={hostCharts(u)} rangeText={rangeLabel[range]} withDay={range === "7d"} resolution={u.resolution} />}
      </div>
    </section>
  );
}
