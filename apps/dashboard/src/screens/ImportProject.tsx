import { useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import type { ImportAppInput } from "@onenomad/schema/entities/app";
import type { GithubDetectedService, GithubInspection } from "@onenomad/schema/entities/git-connection";
import { envVarLimits } from "@onenomad/schema/entities/env-var";
import type { Project } from "@onenomad/schema/entities/project";
import { api, useLoad, validationProblem, type Problem } from "../api.ts";
import { parseDotenv } from "../dotenv.ts";
import { commandHint, frameworkIcon, frameworkLabel, frameworkOptions, importEnv, repositoryName, type CommandKind, type EnvRow } from "../new-project.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { appPath, Shell } from "../shell.tsx";
import { Dialog, Icon, ProblemNote, Skeleton, Status } from "../ui.tsx";
import { deploymentPath, FailureDiagnosis, Steps, useAppScope, useLiveDeployment } from "./parts.tsx";
import "../new-project.css";

// "Configure Project" as Vercel's page of that name: the repository and branch, a name, the framework the repository was read
// as, the root directory, build commands and variables, then one Deploy button. Deploying turns the same page into the live
// build (the deployment is in the address, so a reload keeps following it) and then into the finished screen.

const commandLabels: Record<CommandKind, string> = { install: "Install Command", build: "Build Command", start: "Start Command" };
const commandKinds: CommandKind[] = ["install", "build", "start"];
const serviceLabels: Record<GithubDetectedService["kind"], string> = { postgres: "Postgres database", redis: "Redis", bucket: "Bucket" };
const serviceKey = (s: GithubDetectedService) => `${s.kind}:${s.variable}`;
const serviceTitle = (s: GithubDetectedService) => (s.kind === "bucket" ? <>Bucket, as <span className="mono">{s.variable}_ENDPOINT</span>, <span className="mono">{s.variable}_BUCKET</span> …</> : <>{serviceLabels[s.kind]} as <span className="mono">{s.variable}</span></>);

/** The variables the person fills in: the ones with a default, and the ones only they can give (empty when the example has nothing worth offering). */
function detectedRows(insp: GithubInspection): EnvRow[] {
  const rows = insp.variables.filter((v) => v.source === "default" || v.source === "provide").map((v, i) => ({ id: i + 1, key: v.key, value: v.value ?? "", secret: v.secret }));
  return rows.length ? rows : [{ id: 0, key: "", value: "", secret: false }];
}

function Disclosure({ title, summary, children }: { title: string; summary?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="card disclosure">
      <h2 className="disclosure-title">
        <button type="button" className="disclosure-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <Icon name="chevron-right" className="icon-sm disclosure-chevron" /><span>{title}</span>{summary && <span className="fg-2 truncate disclosure-summary">{summary}</span>}
        </button>
      </h2>
      <div id={id} className="card-body stack-4 disclosure-body" hidden={!open}>{children}</div>
    </section>
  );
}

function RootDirectoryDialog({ current, options, onPick, onClose }: { current: string; options: { path: string; label: string }[]; onPick: (path: string) => void; onClose: () => void }) {
  const [choice, setChoice] = useState(current);
  return (
    <Dialog title="Root Directory" lede="Select the directory where your source code is located. The build runs in it." onClose={onClose} onSubmit={() => onPick(choice)}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit">Continue</button></>}>
      <div className="list" role="radiogroup" aria-label="Root directory">
        {options.map((o) => (
          <label className="choice-row" key={o.path}>
            <span className="choice-text"><span className="choice-title mono">{o.path === "." ? "./" : o.path}</span><span className="help">{o.label}</span></span>
            <input className="radio" type="radio" name="root" value={o.path} checked={choice === o.path} onChange={() => setChoice(o.path)} />
          </label>
        ))}
      </div>
    </Dialog>
  );
}

function EnvEditor({ rows, setRows }: { rows: EnvRow[]; setRows: (r: EnvRow[]) => void }) {
  const nextId = useRef(rows.reduce((m, r) => Math.max(m, r.id), 0) + 1);
  const [pasting, setPasting] = useState(false);
  const [text, setText] = useState("");
  const parsed = useMemo(() => parseDotenv(text), [text]);
  const blank = (): EnvRow => ({ id: nextId.current++, key: "", value: "", secret: false });
  const edit = (id: number, patch: Partial<EnvRow>) => setRows(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  // Variables from a .env: a name already in the rows takes the new value, the others are added, and empty rows go.
  const merge = (vars: { key: string; value: string }[]) => {
    const kept = rows.filter((r) => r.key.trim() || r.value);
    const next = kept.map((r) => { const v = vars.find((x) => x.key === r.key.trim()); return v ? { ...r, value: v.value } : r; });
    for (const v of vars) if (!kept.some((r) => r.key.trim() === v.key)) next.push({ id: nextId.current++, key: v.key, value: v.value, secret: false });
    setRows(next.length ? next : [blank()]);
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text");
    if (!/[=\n]/.test(pasted)) return;
    const p = parseDotenv(pasted);
    if (p.variables.length === 0) return;
    e.preventDefault();
    merge(p.variables);
  };
  const tooMany = parsed.variables.length > envVarLimits.perAppAndKind;
  return (
    <div className="stack-4">
      <p className="help">Set for Production and Preview, and in place before the first build. Paste a <span className="mono">.env</span> into a name field to fill the rows. A secret is encrypted and hidden after saving.</p>
      <div className="env-rows" role="group" aria-label="Environment variables">
        {rows.map((r, i) => (
          <div className="env-row" key={r.id}>
            <input className="input mono" aria-label={`Name of variable ${i + 1}`} placeholder="EXAMPLE_NAME" autoComplete="off" spellCheck={false} maxLength={envVarLimits.keyMaxLength} value={r.key} onChange={(e) => edit(r.id, { key: e.target.value })} onPaste={onPaste} />
            <input className="input mono" aria-label={`Value of variable ${i + 1}`} placeholder="I9JU23NF394R6HH" autoComplete="off" spellCheck={false} type={r.secret ? "password" : "text"} value={r.value} onChange={(e) => edit(r.id, { value: e.target.value })} />
            <label className="env-secret"><input className="check" type="checkbox" checked={r.secret} onChange={(e) => edit(r.id, { secret: e.target.checked })} /><span>Secret</span></label>
            <button className="more" type="button" aria-label={`Remove variable ${i + 1}`} onClick={() => setRows(rows.length > 1 ? rows.filter((x) => x.id !== r.id) : [blank()])}><Icon name="x" /></button>
          </div>
        ))}
      </div>
      <div className="btn-row">
        <button className="btn" type="button" onClick={() => setRows([...rows, blank()])}><Icon name="plus" />Add Another</button>
        <button className="btn btn-ghost" type="button" aria-expanded={pasting} onClick={() => setPasting(!pasting)}><Icon name="list" />Paste .env</button>
      </div>
      {pasting && (
        <div className="field">
          <label className="label" htmlFor="env-paste">.env contents</label>
          <textarea className="textarea" id="env-paste" rows={6} autoComplete="off" spellCheck={false} placeholder={"API_URL=https://api.example.com\nSTRIPE_KEY=..."} value={text} onChange={(e) => setText(e.target.value)} />
          {text.trim() && (
            <div className="stack-2" aria-live="polite">
              <div className="medium">{parsed.variables.length} {parsed.variables.length === 1 ? "variable" : "variables"} found</div>
              {tooMany && <div className="field-error">At most {envVarLimits.perAppAndKind} variables can be added.</div>}
              {parsed.problems.map((p) => <div className="field-error" key={p.line}>Line {p.line}: {p.reason}.</div>)}
            </div>
          )}
          <div><button className="btn" type="button" disabled={parsed.variables.length === 0 || tooMany} onClick={() => { merge(parsed.variables); setText(""); setPasting(false); }}>Add {parsed.variables.length || ""} {parsed.variables.length === 1 ? "Variable" : "Variables"}</button></div>
        </div>
      )}
    </div>
  );
}

function Configure({ repository, installation, projectRef }: { repository: string; installation: number | undefined; projectRef: string | null }) {
  const existing = useLoad((signal) => (projectRef ? api.projectsGet({ params: { project: projectRef }, signal }) : Promise.resolve(undefined)), [projectRef]);
  const branches = useLoad((signal) => api.githubBranches({ query: { repository, ...(installation ? { installation } : {}), limit: 100 }, signal }), [repository, installation]);
  const defaultBranch = branches.data?.items.find((b) => b.default)?.name ?? branches.data?.items[0]?.name;
  // Production is main when the repository has one, else its default branch, as the import route decides.
  const production = branches.data?.items.some((b) => b.name === "main") ? "main" : defaultBranch;
  const [branch, setBranch] = useState("");
  const selected = branch || production;
  const ref = selected !== defaultBranch ? selected : undefined;
  const [root, setRoot] = useState(".");
  const inspected = useLoad((signal) => api.githubInspect({ query: { repository, ...(installation ? { installation } : {}), ...(ref ? { ref } : {}), ...(root !== "." ? { rootDirectory: root } : {}) }, signal }), [repository, installation, ref, root]);
  const insp = inspected.data;
  // The folders worth offering come from looking at the top of the repository; inspecting one folder does not replace them.
  const [dirs, setDirs] = useState<{ path: string; label: string }[]>([]);
  useEffect(() => { if (insp && insp.rootDirectory === ".") setDirs(insp.rootDirectories.map((d) => ({ path: d.path, label: frameworkLabel(d.framework, d.frameworkName) }))); }, [insp]);

  const [name, setName] = useState<string | null>(null);
  const [preset, setPreset] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<Record<CommandKind, { on: boolean; value: string }>>({ install: { on: false, value: "" }, build: { on: false, value: "" }, start: { on: false, value: "" } });
  const [port, setPort] = useState("");
  const [rows, setRows] = useState<EnvRow[]>([{ id: 0, key: "", value: "", secret: false }]);
  const { user } = useSession();
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  // The detected variables replace the rows only while the person has not touched them (the same array as the last prefill).
  const prefill = useRef<EnvRow[] | null>(null);
  useEffect(() => {
    if (!insp) return;
    setRows((current) => {
      if (current !== prefill.current && current.some((r) => r.key.trim())) return current;
      return (prefill.current = detectedRows(insp));
    });
  }, [insp]);
  const [pickingRoot, setPickingRoot] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();

  const project: Project | undefined = existing.data;
  const framework = preset ?? insp?.framework ?? "other";
  const detected = !!insp && framework === insp.framework;
  const docker = framework === "docker";
  const placeholder = (kind: CommandKind) => {
    if (docker) return "Uses the Dockerfile";
    const suggested = detected ? insp?.[`${kind}Command`] ?? null : commandHint(framework, insp?.packageManager ?? null, kind);
    return suggested ?? "Automatic";
  };
  const typed = (key: string) => rows.some((r) => r.key.trim() === key && r.value !== "");
  const services = insp?.services ?? [];
  // A Postgres or Redis whose variable is given below is not created: the given value wins.
  const creating = user.isOwner ? services.filter((s) => !unticked.has(serviceKey(s)) && (s.kind === "bucket" || !typed(s.variable))) : [];
  const automatic = (insp?.variables ?? []).filter((v) => (v.source === "generate" || v.source === "appUrl") && !rows.some((r) => r.key.trim() === v.key));
  const leftEmpty = new Set((insp?.variables ?? []).filter((v) => v.source === "provide").map((v) => v.key));
  const rootOptions = [{ path: ".", label: "The top of the repository" }, ...dirs, ...(root !== "." && !dirs.some((d) => d.path === root) ? [{ path: root, label: "Chosen folder" }] : [])];
  const defaultName = repositoryName(repository);
  const chooseRoot = (path: string) => { setPickingRoot(false); if (path !== root) { setRoot(path); setPreset(null); } };

  const deploy = async () => {
    setBusy(true);
    setProblem(undefined);
    const commands = Object.fromEntries(commandKinds.flatMap((k) => (overrides[k].on && overrides[k].value.trim() && !docker ? [[`${k}Command`, overrides[k].value.trim()]] : [])));
    const body: ImportAppInput = {
      repository,
      ...(selected ? { branch: selected } : {}),
      ...(root !== "." ? { rootDirectory: root } : {}),
      ...(Object.keys(commands).length ? { buildSettings: commands } : {}),
      ...(port.trim() ? { port: Number(port) } : {}),
    };
    // A variable only the person can give, left empty, is left out rather than set to an empty value.
    const env = [
      ...importEnv(rows.filter((r) => r.value !== "" || !leftEmpty.has(r.key.trim()))),
      ...automatic.map((v) => (v.source === "generate" ? { key: v.key, generate: "secret" as const, secret: true, target: ["production" as const, "preview" as const] } : { key: v.key, generate: "appUrl" as const, secret: false, target: ["production" as const] })),
    ];
    if (env.length) body.env = env;
    if (creating.length) body.services = creating.map((s) => ({ kind: s.kind, variable: s.variable, ...(s.extensions.length ? { extensions: s.extensions } : {}) }));
    try {
      const done = project
        ? { ...(await api.appsImport({ params: { project: project.id }, body: { ...body, ...(name?.trim() ? { name: name.trim() } : {}) } })), project }
        : await api.projectsImport({ body: { ...body, ...(name?.trim() ? { projectName: name.trim() } : {}) } });
      const slug = done.project.slug;
      navigate(`/new/import?deployment=${done.deployment.id}&project=${encodeURIComponent(slug)}&app=${encodeURIComponent(done.app.slug)}&repository=${encodeURIComponent(repository)}`, { replace: true });
    } catch (e) { setProblem(validationProblem(e)); setBusy(false); }
  };

  const back = `/new${projectRef ? `?project=${encodeURIComponent(projectRef)}` : ""}`;
  const err = existing.error ?? branches.error ?? inspected.error;
  const ready = !!insp && !!defaultBranch && !busy && (!projectRef || !!project);

  return (
    <Shell nav={projectRef ? "Apps" : "Projects"} project={project} title="Configure Project" narrow
      crumbs={[{ label: projectRef ? "Add App" : "New Project", to: back }, { label: "Configure Project" }]}>
      {pickingRoot && <RootDirectoryDialog current={root} options={rootOptions} onPick={chooseRoot} onClose={() => setPickingRoot(false)} />}
      <div className="page-head">
        <div>
          <h1 className="h1">Configure Project</h1>
          <p className="lede">{project ? <>Importing into <b>{project.name}</b>. </> : "You're almost done. "}Check the settings, then deploy. Everything here can be changed later.</p>
        </div>
      </div>
      {err && <ProblemNote problem={err} className="mb-4" />}
      <div className="stack-4">
        <section className="card" aria-labelledby="cfg-repo">
          <div className="card-head">
            <h2 className="card-title" id="cfg-repo"><Icon name="git-branch" className="icon-sm" /><span className="mono truncate">{repository}</span></h2>
            <div className="select">
              <select aria-label="Production branch" value={selected || ""} disabled={!branches.data} onChange={(e) => { setBranch(e.target.value === production ? "" : e.target.value); setPreset(null); }}>
                {!branches.data && <option value="">Loading…</option>}
                {branches.data?.items.map((b) => <option key={b.name} value={b.name}>{b.name}{b.name === selected ? " (production)" : ""}</option>)}
              </select>
            </div>
          </div>
          <div className="card-body stack-4">
            {project ? (
              <>
                <div className="field"><span className="label">Project</span><div className="fixed-value"><span className="tile tile-sm" aria-hidden="true">{project.name.charAt(0).toUpperCase()}</span><span className="truncate">{project.name}</span></div></div>
                <div className="field"><label className="label" htmlFor="cfg-name">App Name</label><input className="input" id="cfg-name" autoComplete="off" maxLength={100} placeholder={defaultName} value={name ?? ""} onChange={(e) => setName(e.target.value)} /></div>
              </>
            ) : (
              <div className="field"><label className="label" htmlFor="cfg-name">Project Name</label><input className="input" id="cfg-name" autoComplete="off" maxLength={100} placeholder={defaultName} value={name ?? defaultName} onChange={(e) => setName(e.target.value)} /></div>
            )}
            <div className="field-grid">
              <div className="field">
                <label className="label" htmlFor="cfg-framework">Framework Preset</label>
                {!insp ? <div className="skel-row"><span className="skel" /></div> : (
                  <div className="preset"><span className="tile" aria-hidden="true"><Icon name={frameworkIcon(framework)} className="icon-sm" /></span>
                    <div className="select select-block">
                      <select id="cfg-framework" value={framework} onChange={(e) => setPreset(e.target.value)}>
                        {!frameworkOptions.some((o) => o.value === framework) && <option value={framework}>{frameworkLabel(framework, insp.frameworkName)}</option>}
                        {frameworkOptions.map((o) => <option key={o.value} value={o.value}>{o.label}{o.value === insp.framework ? " (detected)" : ""}</option>)}
                      </select>
                    </div>
                  </div>
                )}
              </div>
              <div className="field">
                <span className="label" id="cfg-root-label">Root Directory</span>
                <div className="root-pick">
                  <span className="input root-value mono truncate" aria-labelledby="cfg-root-label">{root === "." ? "./" : root}</span>
                  <button className="btn" type="button" onClick={() => setPickingRoot(true)} disabled={!insp}>Edit</button>
                </div>
              </div>
            </div>
            {insp && !project && insp.rootDirectories.length > 0 && root === "." && <div className="note-info"><Icon name="info" className="icon-sm" /><span>This repository holds {insp.rootDirectories.length === 1 ? "an app" : "several apps"} in {insp.rootDirectories.slice(0, 4).map((d) => d.path).join(", ")}{insp.rootDirectories.length > 4 ? " and more" : ""}. Use Edit to pick the folder to deploy.</span></div>}
            {insp?.notes.map((n) => <div className="note-info" key={n}><Icon name="info" className="icon-sm" /><span>{n}</span></div>)}
          </div>
        </section>

        <Disclosure title="Build and Output Settings" summary={docker ? "Dockerfile" : commandKinds.some((k) => overrides[k].on) ? "Overridden" : "Automatic"}>
          {docker && <div className="note-info"><Icon name="info" className="icon-sm" /><span>The build uses the Dockerfile as written; the commands are ignored.</span></div>}
          {commandKinds.map((k) => (
            <div className="field" key={k}>
              <label className="label" htmlFor={`cfg-${k}`}>{commandLabels[k]}</label>
              <div className="override-row">
                <input className="input mono" id={`cfg-${k}`} autoComplete="off" spellCheck={false} disabled={!overrides[k].on || docker} placeholder={placeholder(k)} value={overrides[k].on ? overrides[k].value : ""} onChange={(e) => setOverrides({ ...overrides, [k]: { on: true, value: e.target.value } })} />
                <label className="override"><span>Override</span><input className="switch" type="checkbox" role="switch" aria-label={`Override ${commandLabels[k].toLowerCase()}`} disabled={docker} checked={overrides[k].on && !docker} onChange={(e) => setOverrides({ ...overrides, [k]: { on: e.target.checked, value: overrides[k].value } })} /></label>
              </div>
            </div>
          ))}
          <div className="field">
            <label className="label" htmlFor="cfg-port">Port</label>
            <input className="input mono input-num" id="cfg-port" inputMode="numeric" placeholder={String(insp?.port ?? 3000)} value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
            <span className="help">The port your app listens on. The server sets <span className="mono">PORT</span> to it.</span>
          </div>
        </Disclosure>

        {services.length > 0 && (
          <section className="card" aria-labelledby="cfg-services">
            <div className="card-head"><h2 className="card-title" id="cfg-services"><Icon name="database" className="icon-sm" />Databases and Storage</h2></div>
            <div className="card-body stack-2">
              {!user.isOwner && <div className="note-info"><Icon name="info" className="icon-sm" /><span>This app needs {services.map((s) => serviceLabels[s.kind].toLowerCase()).join(" and ")}. Only the server's owner can create them: ask them, or connect existing ones to the app after the import.</span></div>}
              {user.isOwner && services.map((s) => {
                const given = s.kind !== "bucket" && typed(s.variable);
                return (
                  <label className="choice" key={serviceKey(s)}>
                    <input className="check" type="checkbox" disabled={given} checked={!given && !unticked.has(serviceKey(s))} onChange={(e) => { const next = new Set(unticked); if (e.target.checked) next.delete(serviceKey(s)); else next.add(serviceKey(s)); setUnticked(next); }} />
                    <span className="choice-text">
                      <span className="choice-title">{serviceTitle(s)}{s.extensions.includes("vector") && <> <span className="badge">pgvector</span></>}</span>
                      <span className="help">{given ? <><span className="mono">{s.variable}</span> is set under Environment Variables, so none is created.</> : `${s.because.join(" ")} Created and connected before the first build.`}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        )}

        <Disclosure title="Environment Variables" summary={rows.some((r) => r.key.trim()) || automatic.length ? `${rows.filter((r) => r.key.trim()).length + automatic.length} set` : undefined}>
          {automatic.length > 0 && <div className="note-info"><Icon name="info" className="icon-sm" /><span>Set automatically: {automatic.map((v, i) => <span key={v.key}>{i ? ", " : ""}<span className="mono">{v.key}</span> ({v.source === "generate" ? "a random secret" : "this app's address"})</span>)}. Add a row with the same name to give your own value.</span></div>}
          {rows.some((r) => r.value === "" && leftEmpty.has(r.key.trim())) && <div className="note-info"><Icon name="info" className="icon-sm" /><span>The repository's example lists variables only you can fill in. Empty ones are left out; set them later with <span className="mono">camp env set</span> or on the app's Environment Variables page.</span></div>}
          <EnvEditor rows={rows} setRows={setRows} />
        </Disclosure>

        {problem && <ProblemNote problem={problem} />}
        <button className="btn btn-primary btn-lg btn-block" type="button" disabled={!ready} onClick={deploy}>{busy ? "Deploying…" : "Deploy"}</button>
      </div>
    </Shell>
  );
}

function ImportRun({ deploymentId, projectRef, appRef, repository }: { deploymentId: string; projectRef: string; appRef: string; repository: string | null }) {
  const scope = useAppScope(projectRef, appRef);
  const { dep, d, running, log } = useLiveDeployment(deploymentId);
  const { project, app } = scope.data ?? {};
  const err = scope.error ?? dep.error;
  const url = d?.url ?? (d?.status === "live" ? app?.url : null) ?? null;
  const host = url ? new URL(url).host : null;
  const failed = d?.status === "failed" || d?.status === "cancelled";

  return (
    <Shell nav="Projects" project={project} app={app} title="Deploying" narrow crumbs={[{ label: "New Project", to: "/new" }, { label: d?.status === "live" ? "Congratulations!" : "Deploying" }]}>
      {err && <ProblemNote problem={err} className="mb-4" />}
      {!d || !project || !app ? (dep.loading || scope.loading) && <Skeleton rows={4} /> : (
        <div className="stack-4">
          {d.status === "live" ? (
            <section className="card congrats" aria-labelledby="done-title">
              <div className="card-body stack-4">
                <div className="congrats-head">
                  <span className="congrats-mark" aria-hidden="true"><Icon name="circle-check" /></span>
                  <div><h1 className="h1" id="done-title">Congratulations!</h1><p className="lede">{app.name} is live{repository ? <> from <span className="mono">{repository}</span></> : null}. Every push to the production branch can now be deployed, and other branches get previews.</p></div>
                </div>
                <div className="preview-card">
                  <div className="preview-bar" aria-hidden="true"><span /><span /><span /><span className="preview-url mono truncate">{host ?? "Address assigned shortly"}</span></div>
                  <div className="preview-body"><span className="tile tile-lg" aria-hidden="true">{app.name.charAt(0).toUpperCase()}</span><div><div className="medium">{app.name}</div><div className="fg-2 text-sm">in {project.name}</div></div><Status status="live" /></div>
                </div>
                {url && <p>Your app is at <a className="ulink mono" href={url} target="_blank" rel="noreferrer">{host}</a></p>}
                <div className="btn-row">
                  <Link className="btn btn-primary btn-lg" to={appPath(project, app)}>Continue to Dashboard</Link>
                  <Link className="btn btn-lg" to={`${appPath(project, app)}/domains`}><Icon name="globe" />Add a domain</Link>
                  {url && <a className="btn btn-lg btn-ghost" href={url} target="_blank" rel="noreferrer">Visit<Icon name="arrow-up-right" className="icon-sm" /></a>}
                </div>
              </div>
            </section>
          ) : (
            <div className="page-head">
              <div>
                <h1 className="h1">{failed ? "The deploy did not finish" : `Deploying ${app.name}`}</h1>
                <p className="lede">{failed ? <>{app.name} was created in {project.name}, but its first deploy {d.status === "cancelled" ? "was cancelled" : "failed"}.</> : <>Building {repository ? <span className="mono">{repository}</span> : "the repository"}. You can leave this page; the deploy carries on.</>}</p>
              </div>
              <div className="btn-row"><Status status={d.status} />{running && <span className="fg-2 text-sm">Following the build log</span>}</div>
            </div>
          )}
          <FailureDiagnosis d={d} project={project} app={app} />
          {failed && <div className="btn-row"><Link className="btn btn-primary" to={deploymentPath(project, app, deploymentId)}>Open the deployment</Link><Link className="btn" to={appPath(project, app)}>Continue to Dashboard</Link></div>}
          <Steps d={d} log={log} />
        </div>
      )}
    </Shell>
  );
}

export function ImportProject() {
  const { query } = useLocation();
  const deployment = query.get("deployment");
  const repository = query.get("repository");
  if (deployment) return <ImportRun key={deployment} deploymentId={deployment} projectRef={query.get("project") ?? ""} appRef={query.get("app") ?? ""} repository={repository} />;
  if (!repository) {
    return (
      <Shell nav="Projects" title="Configure Project">
        <div className="first-run"><h1 className="h1">No repository chosen</h1><p className="lede">Pick one on <Link className="link" to="/new">the New Project page</Link>.</p></div>
      </Shell>
    );
  }
  const installation = Number(query.get("installation")) || undefined;
  return <Configure key={`${repository}|${query.get("project") ?? ""}`} repository={repository} installation={installation} projectRef={query.get("project")} />;
}

