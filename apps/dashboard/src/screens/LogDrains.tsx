import { useState } from "react";
import { datadogSites, drainSources, drainLimits, unverifiedNoteFor, type Drain, type DrainCreated, type DrainDestinationInput } from "@onenomad/schema/entities/drain";
import { environmentKinds } from "@onenomad/schema/entities/environment";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { agoInline } from "../format.ts";
import { Shell } from "../shell.tsx";
import { Cmd, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// Account Log Drains: where the runtime, build and request logs of the chosen projects, sources and environments are sent on.
// Keys are write-only (the API never returns them), so editing a destination means typing it again. The signing secret of an
// https drain is shown once, after it is made.

const kindLabel = { https: "HTTPS address", datadog: "Datadog", axiom: "Axiom", betterstack: "Better Stack", syslog: "Syslog over TLS" } as const;
type Kind = keyof typeof kindLabel;
const sourceLabel = { runtime: "Runtime logs", build: "Build logs", request: "Requests" } as const;

const where = (d: Drain): string => {
  const x = d.destination;
  switch (d.kind) {
    case "https": return `${x.url} (${x.format})`;
    case "datadog": return `Datadog ${x.site}`;
    case "axiom": return `Axiom ${x.dataset}`;
    case "betterstack": return `Better Stack ${x.host}`;
    case "syslog": return `Syslog ${x.host}:${x.port}`;
    default: return d.kind;
  }
};

const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...list, v] : list.filter((x) => x !== v));

function DrainDialog({ drain, onClose, onSaved }: { drain: Drain | null; onClose: () => void; onSaved: (created: DrainCreated | null) => void }) {
  const projects = useLoad(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  const [name, setName] = useState(drain?.name ?? "");
  const [replace, setReplace] = useState(!drain);
  const [kind, setKind] = useState<Kind>((drain?.kind as Kind | undefined) ?? "https");
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<"ndjson" | "json">("ndjson");
  const [headers, setHeaders] = useState("");
  const [site, setSite] = useState<(typeof datadogSites)[number]>("datadoghq.com");
  const [key, setKey] = useState("");
  const [dataset, setDataset] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(String(drainLimits.defaultSyslogPort));
  const [everyProject, setEveryProject] = useState(!drain || drain.projects.length === 0);
  const [picked, setPicked] = useState<string[]>(drain?.projects.map((p) => p.slug) ?? []);
  const [sources, setSources] = useState<string[]>(drain?.sources ?? [...drainSources]);
  const [environments, setEnvironments] = useState<string[]>(drain?.environments ?? [...environmentKinds]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();

  const destination = (): DrainDestinationInput => {
    switch (kind) {
      case "https": return { kind, url: url.trim(), format, headers: Object.fromEntries(headers.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf(":"); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })) };
      case "datadog": return { kind, site, apiKey: key.trim() };
      case "axiom": return { kind, dataset: dataset.trim(), token: key.trim(), ...(host.trim() && { host: host.trim() }) };
      case "betterstack": return { kind, host: host.trim(), token: key.trim() };
      case "syslog": return { kind, host: host.trim(), port: Number(port) };
    }
  };
  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const scope = { projects: everyProject ? [] : picked, sources, environments } as { projects: string[]; sources: ("runtime" | "build" | "request")[]; environments: ("production" | "preview")[] };
      if (drain) { await api.drainsUpdate({ params: { drain: drain.id }, body: { name: name.trim(), ...scope, ...(replace && { destination: destination() }) } }); onSaved(null); }
      else onSaved(await api.drainsCreate({ body: { name: name.trim(), destination: destination(), ...scope } }));
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const needsKey = kind === "datadog" || kind === "axiom" || kind === "betterstack";
  const invalid = !name.trim() || sources.length === 0 || environments.length === 0 || (!everyProject && picked.length === 0)
    || (replace && ((kind === "https" && !url.trim()) || (needsKey && !key.trim()) || (kind === "axiom" && !dataset.trim()) || ((kind === "betterstack" || kind === "syslog") && !host.trim())));

  return (
    <Dialog title={drain ? "Edit Log Drain" : "Add Log Drain"} wide onClose={onClose} onSubmit={save}
      lede="Lines are batched and retried. If the receiver stays down, the oldest lines are dropped and counted here, so a slow receiver never slows an app."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || invalid}>{busy ? "Saving…" : drain ? "Save" : "Add Drain"}</button></>}>
      {problem && <ProblemNote problem={problem} />}
      <div className="field">
        <label className="label" htmlFor="drain-name">Name</label>
        <input className="input" id="drain-name" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
      </div>
      {drain && <label className="choice"><input className="check" type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /><span className="choice-text"><span className="choice-title">Change where it sends</span><span className="help">Keys are never shown again, so a new destination needs them typed in full. An https drain cannot be made from another kind.</span></span></label>}
      {replace && <>
        <div className="field">
          <label className="label" htmlFor="drain-kind">Destination</label>
          <div className="select"><select id="drain-kind" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            {(Object.keys(kindLabel) as Kind[]).filter((k) => !drain || drain.kind === "https" || k !== "https").map((k) => <option key={k} value={k}>{kindLabel[k]}{unverifiedNoteFor(k) ? " (not verified)" : ""}</option>)}
          </select></div>
          {unverifiedNoteFor(kind) && <span className="help">{unverifiedNoteFor(kind)}</span>}
        </div>
        {kind === "https" && <>
          <div className="field"><label className="label" htmlFor="drain-url">Address</label><input className="input" id="drain-url" type="url" placeholder="https://logs.example.com/ingest" value={url} onChange={(e) => setUrl(e.target.value)} /></div>
          <div className="field"><label className="label" htmlFor="drain-format">Format</label><div className="select"><select id="drain-format" value={format} onChange={(e) => setFormat(e.target.value as "ndjson" | "json")}><option value="ndjson">One JSON line per log line (NDJSON)</option><option value="json">One JSON array per delivery</option></select></div></div>
          <div className="field"><label className="label" htmlFor="drain-headers">Headers</label><textarea className="textarea" id="drain-headers" rows={3} autoComplete="off" spellCheck={false} placeholder="Authorization: Bearer ..." value={headers} onChange={(e) => setHeaders(e.target.value)} /><span className="help">One per line. Only the names are shown afterwards. Every delivery is signed with the drain's secret.</span></div>
        </>}
        {kind === "datadog" && <div className="field"><label className="label" htmlFor="drain-site">Datadog site</label><div className="select"><select id="drain-site" value={site} onChange={(e) => setSite(e.target.value as typeof site)}>{datadogSites.map((s) => <option key={s} value={s}>{s}</option>)}</select></div></div>}
        {kind === "axiom" && <>
          <div className="field"><label className="label" htmlFor="drain-dataset">Dataset</label><input className="input" id="drain-dataset" value={dataset} onChange={(e) => setDataset(e.target.value)} /></div>
          <div className="field"><label className="label" htmlFor="drain-host">API host</label><input className="input" id="drain-host" placeholder="api.axiom.co" value={host} onChange={(e) => setHost(e.target.value)} /></div>
        </>}
        {(kind === "betterstack" || kind === "syslog") && <div className="field"><label className="label" htmlFor="drain-host">{kind === "syslog" ? "Host" : "Ingesting host"}</label><input className="input" id="drain-host" placeholder={kind === "syslog" ? "logs.example.com" : "s1234.eu-nbg-2.betterstackdata.com"} value={host} onChange={(e) => setHost(e.target.value)} /></div>}
        {kind === "syslog" && <div className="field"><label className="label" htmlFor="drain-port">Port</label><input className="input" id="drain-port" type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} /><span className="help">RFC 5424 over TLS. The server's certificate must be one the system trusts.</span></div>}
        {needsKey && <div className="field"><label className="label" htmlFor="drain-key">{kind === "datadog" ? "API key" : "Token"}</label><input className="input" id="drain-key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} /></div>}
      </>}
      <div className="field">
        <span className="label">Projects</span>
        <label className="choice"><input className="radio" type="radio" name="drain-projects" checked={everyProject} onChange={() => setEveryProject(true)} /><span className="choice-text"><span className="choice-title">Every project</span><span className="help">Including projects made later. Only the owner may.</span></span></label>
        <label className="choice"><input className="radio" type="radio" name="drain-projects" checked={!everyProject} onChange={() => setEveryProject(false)} /><span className="choice-text"><span className="choice-title">These projects</span></span></label>
        {!everyProject && projects.data?.map((p) => <label className="choice" key={p.id}><input className="check" type="checkbox" checked={picked.includes(p.slug)} onChange={(e) => setPicked(toggle(picked, p.slug, e.target.checked))} /><span className="choice-text">{p.name}</span></label>)}
      </div>
      <div className="field">
        <span className="label">Carries</span>
        {drainSources.map((s) => <label className="choice" key={s}><input className="check" type="checkbox" checked={sources.includes(s)} onChange={(e) => setSources(toggle(sources, s, e.target.checked))} /><span className="choice-text">{sourceLabel[s]}</span></label>)}
        {environmentKinds.map((k) => <label className="choice" key={k}><input className="check" type="checkbox" checked={environments.includes(k)} onChange={(e) => setEnvironments(toggle(environments, k, e.target.checked))} /><span className="choice-text">{k === "production" ? "Production" : "Previews"}</span></label>)}
      </div>
    </Dialog>
  );
}

function Delivery({ d }: { d: Drain }) {
  if (!d.enabled) return <span className="fg-2">Switched off</span>;
  if (d.status.lastError) return <span className="row gap-2"><Icon name="circle-alert" className="icon-sm" /><span>{d.status.lastError}</span></span>;
  return <span className="fg-2">{d.status.lastSuccessAt ? `Delivered ${agoInline(d.status.lastSuccessAt)}` : "Nothing sent yet"}</span>;
}

export function LogDrains() {
  const list = useLoad((signal) => api.drainsList({ signal }), []);
  const [editing, setEditing] = useState<Drain | "new" | null>(null);
  const [removing, setRemoving] = useState<Drain | null>(null);
  const [secret, setSecret] = useState<DrainCreated | null>(null);
  const [problem, setProblem] = useState<Problem>();

  const act = async (run: () => Promise<void>) => { setProblem(undefined); try { await run(); list.reload(); } catch (e) { setProblem(problemOf(e)); } };
  const test = (d: Drain) => act(async () => { const r = await api.drainsTest({ params: { drain: d.id } }); toast(`${r.ok ? `A sample line reached ${d.name}.` : `${d.name} did not answer: ${r.error}`}${r.note ? ` ${r.note}` : ""}`); });
  const power = (d: Drain) => act(async () => { await api.drainsUpdate({ params: { drain: d.id }, body: { enabled: !d.enabled } }); });

  return (
    <Shell nav="Log Drains" title="Log Drains">
      <div className="page-head">
        <div><h1 className="h1">Log Drains</h1><p className="lede">Send your apps' runtime, build and request logs to your own log service. <Learn topic="logDrains" /></p></div>
        <button className="btn btn-primary" type="button" onClick={() => setEditing("new")}><Icon name="plus" />Add Drain</button>
      </div>
      {editing && <DrainDialog drain={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={(created) => { setEditing(null); list.reload(); if (created?.signingSecret) setSecret(created); }} />}
      {secret && (
        <Dialog title="Signing Secret" onClose={() => setSecret(null)} foot={<button className="btn btn-primary" type="button" onClick={() => setSecret(null)}>Done</button>}
          lede={<>Every delivery to <strong>{secret.name}</strong> carries <span className="mono">X-Basecamp-Signature: sha256=…</span>, an HMAC-SHA256 of the body made with this secret. It is shown only now, so store it where your receiver can read it.</>}>
          <Cmd text={secret.signingSecret ?? ""} />
        </Dialog>
      )}
      {removing && (
        <PlanDialog title="Delete Log Drain" danger submitLabel="Delete Drain" busyLabel="Deleting…" onClose={() => setRemoving(null)}
          lede={<><span className="mono">{removing.name}</span> stops sending at once. Lines still waiting in its buffer are lost.</>}
          plan={(signal) => api.drainsDelete({ params: { drain: removing.id }, dryRun: true, signal })}
          run={async () => { await api.drainsDelete({ params: { drain: removing.id } }); toast(`${removing.name} is deleted.`); setRemoving(null); list.reload(); }} />
      )}
      {(list.error ?? problem) && <ProblemNote problem={(list.error ?? problem)!} className="mb-4" />}
      {!list.data ? list.loading && <Skeleton rows={3} /> : list.data.items.length === 0 ? (
        <div className="empty">No log drains yet. Add one to send logs to an HTTPS address, Datadog, Axiom, Better Stack or a syslog server.</div>
      ) : (
        <div className="card">
          <div className="list-row list-head" style={{ gridTemplateColumns: "minmax(0, 0.8fr) minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1.2fr) 90px 28px" }}><span>Name</span><span>Sends to</span><span>Carries</span><span>Delivery</span><span>Sent / dropped</span><span /></div>
          {list.data.items.map((d) => (
            <div className="list-row" key={d.id} style={{ gridTemplateColumns: "minmax(0, 0.8fr) minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1.2fr) 90px 28px" }}>
              <span>{d.name}</span>
              <span className="mono">{where(d)}</span>
              <span className="fg-2">{d.projects.length ? d.projects.map((p) => p.name).join(", ") : "Every project"}; {d.sources.join(", ")}</span>
              <Delivery d={d} />
              <span className="fg-2">{d.status.sentLines} / {d.status.droppedLines}</span>
              <Menu label={`Actions for ${d.name}`} items={[
                { label: "Send test line", icon: "arrow-up-right", onSelect: () => void test(d) },
                { label: "Edit", icon: "settings", onSelect: () => setEditing(d) },
                { label: d.enabled ? "Switch off" : "Switch on", icon: "refresh-cw", onSelect: () => void power(d) },
                { label: "Delete", icon: "trash-2", onSelect: () => setRemoving(d), danger: true },
              ]} />
            </div>
          ))}
        </div>
      )}
    </Shell>
  );
}
