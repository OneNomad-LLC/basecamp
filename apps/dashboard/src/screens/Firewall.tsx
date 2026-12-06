import { useState } from "react";
import { FIREWALL_ATTACK_MODE, FIREWALL_BLOCK_LIST, firewallRanges, type Firewall as FirewallValue, type FirewallTraffic } from "@onenomad/schema/entities/firewall";
import { api, useLoad } from "../api.ts";
import type { ChartSpec } from "../chart.ts";
import { ago } from "../format.ts";
import { Shell } from "../shell.tsx";
import { Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";
import { RulesCard, type Change } from "./FirewallRules.tsx";
import { Charts } from "./UsageCharts.tsx";

// Task 10.4: a project's Firewall page, as on Vercel. Traffic by action over time, the rules (FirewallRules.tsx), the IP block list, the attack challenge switch and what
// each rule decided lately. firewallGet and firewallTraffic read; every change asks for its dry-run plan first and is made only when the person confirms it.

type Range = (typeof firewallRanges)[number];
const rangeShort: Record<Range, string> = { "1h": "1 hour", "24h": "24 hours", "7d": "7 days" };
const rangeText: Record<Range, string> = { "1h": "last hour", "24h": "last 24 hours", "7d": "last 7 days" };

function trafficChart(t: FirewallTraffic): ChartSpec {
  const col = (pick: (p: FirewallTraffic["series"][number]) => number) => t.series.map(pick);
  return {
    id: "firewall-traffic", title: "Requests by action", times: t.series.map((p) => Date.parse(p.at)), format: (n) => String(Math.round(n)),
    lines: [{ name: "Allowed", values: col((p) => p.allow) }, { name: "Challenged", values: col((p) => p.challenge) }, { name: "Rate limited", values: col((p) => p.rateLimit) }, { name: "Denied", values: col((p) => p.deny) }],
  };
}

const decider = (rule: FirewallTraffic["rules"][number]): string =>
  rule.ruleId === FIREWALL_BLOCK_LIST ? "IP block list" : rule.ruleId === FIREWALL_ATTACK_MODE ? "Attack challenge mode" : (rule.name ?? "A deleted rule");

function TrafficCard({ project }: { project: string }) {
  const [range, setRange] = useState<Range>("24h");
  const traffic = useLoad((signal) => api.firewallTraffic({ params: { project }, query: { range }, signal }), [project, range]);
  useWhile(true, traffic.reload, 60_000);
  const t = traffic.data;
  const stats: [string, number][] = t ? [["Denied", t.totals.deny], ["Allowed by a rule", t.totals.allow], ["Challenged", t.totals.challenge], ["Rate limited", t.totals.rateLimit]] : [];
  return (
    <>
      <section className="card" aria-labelledby="fw-traffic-title">
        <div className="card-head">
          <h2 className="card-title" id="fw-traffic-title">Traffic</h2>
          <div className="seg seg-text" role="group" aria-label="Time range">
            {firewallRanges.map((r) => <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)}>{rangeShort[r]}</button>)}
          </div>
        </div>
        <div className="card-body">
          {traffic.error && <ProblemNote problem={traffic.error} className="mb-4" />}
          {!t ? traffic.loading && <Skeleton rows={2} /> : (
            <>
              <div className="obs-stats">{stats.map(([label, n]) => <div key={label}><div className="h2 num">{n.toLocaleString("en-US")}</div><div className="fg-2">{label}</div></div>)}</div>
              {t.series.every((p) => p.allow + p.challenge + p.rateLimit + p.deny === 0)
                ? <div className="fg-2">Nothing was denied, allowed by a rule, challenged or rate limited in the {rangeText[range]}. A request that passes with nothing deciding is not counted here.</div>
                : <Charts specs={[trafficChart(t)]} rangeText={rangeText[range]} withDay={range === "7d"} resolution={t.step} />}
            </>
          )}
        </div>
      </section>
      <section className="card" aria-labelledby="fw-events-title">
        <div className="card-head"><div><h2 className="card-title" id="fw-events-title">Recent Events by Rule</h2><p className="help">What decided, in the {rangeText[range]}, busiest first. A rule since deleted keeps its counts for seven days.</p></div></div>
        {!t ? <div className="card-body"><Skeleton rows={2} /></div> : t.rules.length === 0 ? <div className="card-body fg-2">No events in this range.</div> : (
          <div className="obs-scroll">
            <table className="obs-table">
              <thead><tr><th scope="col">Decided by</th><th scope="col">Denied</th><th scope="col">Allowed</th><th scope="col">Challenged</th><th scope="col">Rate limited</th><th scope="col">Total</th></tr></thead>
              <tbody>{t.rules.map((r) => <tr key={r.ruleId}><th scope="row" className={r.name === null && r.ruleId.startsWith("fwr_") ? "fg-2" : undefined}>{decider(r)}</th><td className="num">{r.deny}</td><td className="num">{r.allow}</td><td className="num">{r.challenge}</td><td className="num">{r.rateLimit}</td><td className="num">{r.total}</td></tr>)}</tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

function BlockDialog({ project, onClose, onReview }: { project: string; onClose: () => void; onReview: (c: Change) => void }) {
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const body = { value: value.trim(), ...(note.trim() && { note: note.trim() }) };
  return (
    <Dialog title="Block an Address" onClose={onClose} onSubmit={() => { if (body.value) onReview({ title: "Block an Address", lede: <>Every request from <span className="mono">{body.value}</span> is answered 403, before any rule, even an allow rule. Do not block your own address.</>, submit: "Block", busy: "Blocking…", done: `${body.value} is blocked.`, plan: (signal) => api.firewallBlocksCreate({ params: { project }, body, dryRun: true, signal }), run: () => api.firewallBlocksCreate({ params: { project }, body }) }); }}
      lede="An IP address or a range in CIDR form, such as 203.0.113.0/24 or 2001:db8::/32. You see what it would do before it happens."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!body.value}>Review</button></>}>
      <div className="field"><label className="label" htmlFor="fw-block-value">Address or range</label><input className="input mono" id="fw-block-value" autoComplete="off" spellCheck={false} placeholder="203.0.113.0/24" value={value} onChange={(e) => setValue(e.target.value)} /></div>
      <div className="field"><label className="label" htmlFor="fw-block-note">Note</label><input className="input" id="fw-block-note" maxLength={200} autoComplete="off" placeholder="Optional: why" value={note} onChange={(e) => setNote(e.target.value)} /></div>
    </Dialog>
  );
}

function BlocksCard({ fw, project, onChange }: { fw: FirewallValue; project: string; onChange: (c: Change) => void }) {
  const [adding, setAdding] = useState(false);
  return (
    <section className="card" aria-labelledby="fw-blocks-title">
      <div className="card-head">
        <div><h2 className="card-title" id="fw-blocks-title">IP Block List</h2><p className="help">Checked first: nothing overrides it, not even an allow rule. {fw.blocked.length} of {fw.limits.blocks}.</p></div>
        <button className="btn" type="button" disabled={!fw.active || fw.blocked.length >= fw.limits.blocks} onClick={() => setAdding(true)}><Icon name="plus" />Block Address</button>
      </div>
      {adding && <BlockDialog project={project} onClose={() => setAdding(false)} onReview={(c) => { setAdding(false); onChange(c); }} />}
      {fw.blocked.length === 0 ? <div className="card-body fg-2">No addresses are blocked.</div> : fw.blocked.map((b) => (
        <div className="list-row" key={b.id} style={{ gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 1.6fr) 90px 28px" }}>
          <span className="mono">{b.value}</span>
          <span className="fg-2 truncate">{b.note || "No note"}</span>
          <span className="fg-3">{ago(b.createdAt)}</span>
          <Menu label={`Actions for ${b.value}`} items={[{ label: "Unblock", icon: "trash-2", danger: true, onSelect: () => onChange({
            title: "Unblock an Address", lede: <><span className="mono">{b.value}</span> can reach the project's addresses again, unless a rule stops it.</>, submit: "Unblock", busy: "Unblocking…", done: `${b.value} is unblocked.`,
            plan: (signal) => api.firewallBlocksDelete({ params: { project, block: b.id }, dryRun: true, signal }), run: () => api.firewallBlocksDelete({ params: { project, block: b.id } }),
          }) }]} />
        </div>
      ))}
    </section>
  );
}

function AttackCard({ fw, project, onChange }: { fw: FirewallValue; project: string; onChange: (c: Change) => void }) {
  const next = !fw.attackChallenge;
  const body = { attackChallenge: next };
  return (
    <section className="card" aria-labelledby="fw-attack-title">
      <div className="card-body">
        <div style={{ display: "flex", justifyContent: "space-between", gap: "var(--space-4)", alignItems: "flex-start" }}>
          <div>
            <h2 className="card-title" id="fw-attack-title">Attack Challenge Mode</h2>
            <p className="help">While it is on, every visitor without a pass answers a short proof-of-work page first (a pass lasts an hour), unless an allow rule lets them through. It also turns away your own API callers and webhooks, so put an allow rule above for them, or switch it on only while you are under attack.</p>
          </div>
          <input className="switch" type="checkbox" role="switch" aria-labelledby="fw-attack-title" checked={fw.attackChallenge} disabled={next && !fw.active}
            onChange={() => onChange({
              title: next ? "Switch On Attack Challenge Mode" : "Switch Off Attack Challenge Mode", submit: next ? "Switch On" : "Switch Off", busy: "Saving…", done: next ? "Attack challenge mode is on." : "Attack challenge mode is off.",
              lede: next ? "Every visitor without a pass gets the proof-of-work page. Clients that do not run scripts, such as curl, are turned away." : "Visitors are no longer asked to prove they are a browser, apart from what a challenge rule asks.",
              plan: (signal) => api.firewallUpdate({ params: { project }, body, dryRun: true, signal }), run: () => api.firewallUpdate({ params: { project }, body }),
            })} />
        </div>
      </div>
    </section>
  );
}

export function Firewall({ projectRef }: { projectRef: string }) {
  const proj = useLoad((signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]);
  const project = proj.data;
  const loaded = useLoad((signal) => (project ? api.firewallGet({ params: { project: project.id }, signal }) : Promise.resolve(undefined)), [project?.id]);
  const [change, setChange] = useState<Change | null>(null);
  const fw = loaded.data;

  return (
    <Shell nav="Firewall" project={project} title="Firewall">
      <div className="page-head"><div><h1 className="h1">Firewall</h1><p className="lede">Decide at the edge, before a request reaches your app, who is let through, turned away, asked to prove they are a browser, or slowed down. It covers production, previews and custom domains. <Learn topic="firewall" /></p></div></div>
      {(proj.error ?? loaded.error) && <ProblemNote problem={(proj.error ?? loaded.error)!} className="mb-4" />}
      {project && fw ? (
        <div className="stack-4">
          {!fw.active && <div className="well-note well-note-solo"><Icon name="triangle-alert" className="icon-sm" />This server was installed before the edge gate existed and cannot enforce a firewall yet. Adding or switching on a rule, an address or attack challenge mode is refused until you upgrade it. Switching off and deleting still work.</div>}
          <TrafficCard project={project.id} />
          <AttackCard fw={fw} project={project.id} onChange={setChange} />
          <RulesCard fw={fw} project={project.id} onChange={setChange} />
          <BlocksCard fw={fw} project={project.id} onChange={setChange} />
        </div>
      ) : (proj.loading || loaded.loading) && <Skeleton rows={4} />}
      {change && (
        <PlanDialog key={change.title} title={change.title} lede={change.lede} submitLabel={change.submit} busyLabel={change.busy} danger={change.danger} onClose={() => setChange(null)} plan={change.plan}
          run={async () => {
            await change.run(); // a refusal (gate_unavailable, 409) stays in the dialog in the API's words
            setChange(null); toast(change.done); loaded.reload();
          }} />
      )}
    </Shell>
  );
}
