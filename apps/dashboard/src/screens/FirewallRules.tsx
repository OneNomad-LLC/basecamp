import { useState, type ReactNode } from "react";
import { firewallActions, firewallFields, firewallLimits, firewallOpsByField, type Firewall, type FirewallRule } from "@onenomad/schema/entities/firewall";
import { GEO_CREDIT } from "@onenomad/schema/geo";
import type { DryRunPlan } from "@onenomad/schema/routes/define";
import { api } from "../api.ts";
import { actionHelp, actionLabel, blankDraft, conditionsOf, describeConditions, describeLimit, draftOf, fieldLabel, opFor, opLabel, reordered, usesCountry, type ConditionDraft } from "../firewall-form.ts";
import { Dialog, Icon, Menu, ProblemNote } from "../ui.tsx";

// The rules card of a project's Firewall page (task 10.4): the rules in the order they run, with add, edit, move, switch off and delete. Every change asks the
// API for its dry-run plan first (Firewall.tsx shows it); this file only says what to ask.

/** A change waiting for its plan to be read and confirmed. */
export interface Change {
  title: string; lede: ReactNode; submit: string; busy: string; done: string; danger?: boolean;
  plan: (signal: AbortSignal) => Promise<DryRunPlan>; run: () => Promise<unknown>;
}

export function CountryCredit() {
  return <p className="help">Countries come from the DB-IP Lite database. <a className="link" href={GEO_CREDIT.url} target="_blank" rel="noreferrer">{GEO_CREDIT.text}</a>, <a className="link" href={GEO_CREDIT.licenceUrl} target="_blank" rel="noreferrer">{GEO_CREDIT.licence}</a>. Right for most addresses, not all.</p>;
}

function RuleDialog({ rule, onClose, onReview }: { rule: FirewallRule | null; onClose: () => void; onReview: (body: RuleBody) => void }) {
  const [name, setName] = useState(rule?.name ?? "");
  const [action, setAction] = useState<string>(rule?.action ?? "deny");
  const [drafts, setDrafts] = useState<ConditionDraft[]>(rule ? rule.conditions.map(draftOf) : [blankDraft()]);
  const [requests, setRequests] = useState(String(rule?.rateLimit?.requests ?? 100));
  const [windowSeconds, setWindowSeconds] = useState(String(rule?.rateLimit?.windowSeconds ?? 60));
  const [message, setMessage] = useState<string>();

  const set = (i: number, patch: Partial<ConditionDraft>) => setDrafts(drafts.map((d, j) => (j === i ? { ...d, ...patch } : d)));
  const review = () => {
    const built = conditionsOf(drafts);
    if (!built.ok) return setMessage(built.message);
    const limited = action === "rate_limit";
    const r = Number(requests), w = Number(windowSeconds);
    if (limited && (!Number.isInteger(r) || r < 1 || r > firewallLimits.maxRequests || !Number.isInteger(w) || w < 1 || w > firewallLimits.maxWindowSeconds)) {
      return setMessage(`A limit is 1 to ${firewallLimits.maxRequests} requests per 1 to ${firewallLimits.maxWindowSeconds} seconds.`);
    }
    onReview({ name: name.trim(), action: action as RuleBody["action"], conditions: built.conditions, rateLimit: limited ? { requests: r, windowSeconds: w } : null });
  };

  return (
    <Dialog title={rule ? "Edit Rule" : "Add Rule"} wide onClose={onClose} onSubmit={review}
      lede="The first rule whose conditions all hold decides. A rule with no conditions matches every request. You see what saving would do before it happens."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!name.trim()}>Review</button></>}>
      <div className="field">
        <label className="label" htmlFor="fw-name">Name</label>
        <input className="input" id="fw-name" maxLength={firewallLimits.nameMax} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="fw-action">Then</label>
        <div className="select select-block"><select id="fw-action" value={action} onChange={(e) => setAction(e.target.value)}>{firewallActions.map((a) => <option key={a} value={a}>{actionLabel[a]}</option>)}</select></div>
        <span className="help">{actionHelp[action]}</span>
      </div>
      {action === "rate_limit" && (
        <div className="field">
          <span className="label">Limit</span>
          <div className="fw-inline">
            <input className="input" aria-label="Requests" type="number" min={1} max={firewallLimits.maxRequests} value={requests} onChange={(e) => setRequests(e.target.value)} />
            <span className="fg-2">requests per</span>
            <input className="input" aria-label="Window in seconds" type="number" min={1} max={firewallLimits.maxWindowSeconds} value={windowSeconds} onChange={(e) => setWindowSeconds(e.target.value)} />
            <span className="fg-2">seconds, per address</span>
          </div>
        </div>
      )}
      <div className="field">
        <span className="label">When all of these hold</span>
        {drafts.length === 0 && <span className="fg-2">No conditions: every request.</span>}
        {drafts.map((d, i) => (
          <div className="fw-inline" key={i}>
            <div className="select"><select aria-label={`Condition ${i + 1} field`} value={d.field} onChange={(e) => { const field = e.target.value as ConditionDraft["field"]; set(i, { field, op: opFor(field, d.op) }); }}>{firewallFields.map((f) => <option key={f} value={f}>{fieldLabel[f]}</option>)}</select></div>
            <div className="select"><select aria-label={`Condition ${i + 1} operator`} value={d.op} onChange={(e) => set(i, { op: e.target.value as ConditionDraft["op"] })}>{firewallOpsByField[d.field].map((o) => <option key={o} value={o}>{opLabel[o]}</option>)}</select></div>
            <input className="input" style={{ flex: 1, minWidth: 160 }} aria-label={`Condition ${i + 1} values`} autoComplete="off" spellCheck={false} placeholder={d.field === "ip" ? "203.0.113.0/24" : d.field === "country" ? "NL, DE" : d.field === "method" ? "POST" : d.field === "path" ? "/api" : d.field === "host" ? "preview.example.com" : "curl"} value={d.values} onChange={(e) => set(i, { values: e.target.value })} />
            <button className="btn btn-icon btn-ghost" type="button" aria-label={`Remove condition ${i + 1}`} onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}><Icon name="trash-2" /></button>
          </div>
        ))}
        <span className="help">Separate several values with commas: any of them matches (with "is not", none may).</span>
        {drafts.some((d) => d.field === "country") && <CountryCredit />}
        <div><button className="btn" type="button" disabled={drafts.length >= firewallLimits.conditions} onClick={() => setDrafts([...drafts, blankDraft()])}><Icon name="plus" />Add Condition</button></div>
      </div>
      {message && <ProblemNote problem={{ message }} />}
    </Dialog>
  );
}

export interface RuleBody { name: string; action: "deny" | "allow" | "challenge" | "rate_limit"; conditions: FirewallRule["conditions"]; rateLimit: FirewallRule["rateLimit"] }

export function RulesCard({ fw, project, onChange }: { fw: Firewall; project: string; onChange: (c: Change) => void }) {
  const [editing, setEditing] = useState<FirewallRule | "new" | null>(null);
  const params = { project };
  const ids = fw.rules.map((r) => r.id);
  const full = fw.rules.length >= fw.limits.rules;

  const review = (body: RuleBody) => {
    const rule = editing === "new" || editing === null ? null : editing;
    setEditing(null);
    onChange(rule
      ? { title: "Save Rule", lede: <>Change <span className="mono">{rule.name}</span>. Visitors are affected as soon as it is saved.</>, submit: "Save", busy: "Saving…", done: `${body.name} is saved.`,
        plan: (signal) => api.firewallRulesUpdate({ params: { ...params, rule: rule.id }, body, dryRun: true, signal }), run: () => api.firewallRulesUpdate({ params: { ...params, rule: rule.id }, body }) }
      : { title: "Add Rule", lede: "It goes last. Move it up afterwards if an earlier rule should not decide first.", submit: "Add Rule", busy: "Adding…", done: `${body.name} is added.`,
        plan: (signal) => api.firewallRulesCreate({ params, body, dryRun: true, signal }), run: () => api.firewallRulesCreate({ params, body }) });
  };
  const power = (r: FirewallRule) => onChange({
    title: r.enabled ? "Switch Rule Off" : "Switch Rule On", lede: <><span className="mono">{r.name}</span> {r.enabled ? "stops being applied." : "starts being applied to every request."}</>,
    submit: r.enabled ? "Switch Off" : "Switch On", busy: "Saving…", done: `${r.name} is ${r.enabled ? "off" : "on"}.`,
    plan: (signal) => api.firewallRulesUpdate({ params: { ...params, rule: r.id }, body: { enabled: !r.enabled }, dryRun: true, signal }), run: () => api.firewallRulesUpdate({ params: { ...params, rule: r.id }, body: { enabled: !r.enabled } }),
  });
  const remove = (r: FirewallRule) => onChange({
    title: "Delete Rule", danger: true, lede: <><span className="mono">{r.name}</span> is removed. Its counts are kept for their seven days.</>, submit: "Delete Rule", busy: "Deleting…", done: `${r.name} is deleted.`,
    plan: (signal) => api.firewallRulesDelete({ params: { ...params, rule: r.id }, dryRun: true, signal }), run: () => api.firewallRulesDelete({ params: { ...params, rule: r.id } }),
  });
  const move = (from: number, to: number) => {
    const order = reordered(ids, from, to);
    const r = fw.rules[from]!;
    if (order) onChange({
      title: "Move Rule", lede: <><span className="mono">{r.name}</span> moves from {from + 1} to {to + 1}. Rules run in this order, so this can change which one decides.</>, submit: "Move Rule", busy: "Moving…", done: `${r.name} is now ${to + 1}.`,
      plan: (signal) => api.firewallRulesReorder({ params, body: { order }, dryRun: true, signal }), run: () => api.firewallRulesReorder({ params, body: { order } }),
    });
  };
  const cols = { gridTemplateColumns: "28px minmax(0, 2.4fr) minmax(0, 1fr) 76px 28px" };

  return (
    <section className="card" aria-labelledby="fw-rules-title">
      <div className="card-head">
        <div><h2 className="card-title" id="fw-rules-title">Rules</h2><p className="help">Run first to last. The first whose conditions all hold decides. {fw.rules.length} of {fw.limits.rules}.</p></div>
        <button className="btn btn-primary" type="button" disabled={!fw.active || full} title={full ? `A project has at most ${fw.limits.rules} rules.` : undefined} onClick={() => setEditing("new")}><Icon name="plus" />Add Rule</button>
      </div>
      {editing && <RuleDialog rule={editing === "new" ? null : editing} onClose={() => setEditing(null)} onReview={review} />}
      {fw.rules.length === 0 ? <div className="card-body fg-2">No rules. Every request goes through to the app, apart from the block list and attack challenge mode.</div> : (
        <div>
          {fw.rules.map((r, i) => (
            <div className="list-row" style={cols} key={r.id}>
              <span className="fg-3 num">{i + 1}</span>
              <span style={{ minWidth: 0 }}>
                <span className="row-title truncate" style={{ display: "block", opacity: r.enabled ? 1 : 0.6 }}>{r.name}</span>
                <span className="fg-2 truncate" style={{ display: "block", fontSize: "var(--text-sm)" }}>{describeConditions(r)}{describeLimit(r) && ` · ${describeLimit(r)}`}</span>
              </span>
              <span className="fw-inline"><span className={`badge${r.action === "allow" ? "" : " badge-neutral"}`}>{actionLabel[r.action] ?? r.action}</span>{!r.enabled && <span className="badge badge-neutral">Off</span>}</span>
              <span className="fw-inline">
                <button className="btn btn-icon btn-ghost" type="button" aria-label={`Move ${r.name} up`} disabled={i === 0} onClick={() => move(i, i - 1)}><Icon name="arrow-up" /></button>
                <button className="btn btn-icon btn-ghost" type="button" aria-label={`Move ${r.name} down`} disabled={i === fw.rules.length - 1} onClick={() => move(i, i + 1)}><Icon name="arrow-down" /></button>
              </span>
              <Menu label={`Actions for ${r.name}`} items={[
                { label: "Edit", icon: "settings", onSelect: () => setEditing(r), disabled: !fw.active },
                { label: r.enabled ? "Switch off" : "Switch on", icon: "refresh-cw", onSelect: () => power(r), disabled: !r.enabled && !fw.active },
                { label: "Delete", icon: "trash-2", onSelect: () => remove(r), danger: true },
              ]} />
            </div>
          ))}
        </div>
      )}
      {usesCountry(fw.rules) && <div className="card-foot"><CountryCredit /></div>}
    </section>
  );
}
