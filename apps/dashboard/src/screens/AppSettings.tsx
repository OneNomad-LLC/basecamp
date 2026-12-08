import { useEffect, useState, type ReactNode } from "react";
import { redeployCommand } from "@onenomad/schema/brand";
import { defaultBuildMemoryLimitMb, defaultBuildTimeoutMinutes, type App, type UpdateAppInput } from "@onenomad/schema/entities/app";
import { isNomadApiError } from "@onenomad/sdk/errors";
import { api, problemOf, type Problem } from "../api.ts";
import { navigate } from "../router.tsx";
import { projectPath, Shell } from "../shell.tsx";
import { Icon, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog, useAppScope } from "./parts.tsx";
import { DangerCard } from "./ProjectSettings.tsx";
import { RolloutSettingsCard } from "./rollouts.tsx";

// An app's settings, one card per group, each saved on its own with appsUpdate (fields left out are kept). The server checks
// every value; its validation issues are shown under the field they name. Settings apply on the next deploy, and the answer's
// `note` says so in the server's own words.

type Draft = Record<string, string>;

const fromApp = (a: App): Draft => ({
  name: a.name,
  port: String(a.port),
  healthCheckPath: a.healthCheckPath,
  memoryLimitMb: String(a.memoryLimitMb),
  cpuLimit: String(a.cpuLimit),
  skewProtectionMinutes: String(a.skewProtectionMinutes),
  rollbackVersionsKept: String(a.rollbackVersionsKept),
  builder: a.buildSettings.builder,
  rootDirectory: a.buildSettings.rootDirectory,
  installCommand: a.buildSettings.installCommand ?? "",
  buildCommand: a.buildSettings.buildCommand ?? "",
  startCommand: a.buildSettings.startCommand ?? "",
  buildMemoryLimitMb: a.buildSettings.buildMemoryLimitMb == null ? "" : String(a.buildSettings.buildMemoryLimitMb),
  buildTimeoutMinutes: a.buildSettings.buildTimeoutMinutes == null ? "" : String(a.buildSettings.buildTimeoutMinutes),
  productionBranch: a.source.type === "github" ? a.source.branch : "",
  deployOnPush: a.deployOnPush ? "on" : "off",
  previewsEnabled: a.previewBranches.enabled ? "on" : "off",
  previewPatterns: a.previewBranches.patterns.join(", "),
});

const num = (s: string) => (s.trim() === "" ? Number.NaN : Number(s));
const orNull = (s: string) => (s.trim() === "" ? null : s);
const numOrNull = (s: string) => (s.trim() === "" ? null : Number(s));

const groups: { key: string; title: string; lede: string; fields: string[]; body: (d: Draft) => UpdateAppInput; github?: true }[] = [
  { key: "general", title: "Name", lede: "Shown in the dashboard and the CLI. The slug in commands and addresses stays the same.", fields: ["name"], body: (d) => ({ name: d.name!.trim() }) },
  {
    key: "runtime", title: "Runtime", lede: "How the running app is started and checked. The health check must answer 2xx or 3xx before traffic switches to a new version.",
    fields: ["port", "healthCheckPath", "memoryLimitMb", "cpuLimit", "skewProtectionMinutes", "rollbackVersionsKept"],
    body: (d) => ({ port: num(d.port!), healthCheckPath: d.healthCheckPath!, memoryLimitMb: num(d.memoryLimitMb!), cpuLimit: num(d.cpuLimit!), skewProtectionMinutes: num(d.skewProtectionMinutes!), rollbackVersionsKept: num(d.rollbackVersionsKept!) }),
  },
  {
    key: "build", title: "Build", lede: "How a deployed folder becomes an image. Leave a command empty to let the automatic builder choose.",
    fields: ["builder", "rootDirectory", "installCommand", "buildCommand", "startCommand", "buildMemoryLimitMb", "buildTimeoutMinutes"],
    body: (d) => ({ buildSettings: {
      builder: d.builder as "auto" | "dockerfile", rootDirectory: d.rootDirectory!,
      installCommand: orNull(d.installCommand!), buildCommand: orNull(d.buildCommand!), startCommand: orNull(d.startCommand!),
      buildMemoryLimitMb: numOrNull(d.buildMemoryLimitMb!), buildTimeoutMinutes: numOrNull(d.buildTimeoutMinutes!),
    } }),
  },
  {
    key: "git", title: "Production Branch", github: true, fields: ["productionBranch", "deployOnPush"], body: (d) => ({ productionBranch: d.productionBranch!.trim(), deployOnPush: d.deployOnPush === "on" }),
    lede: "A push to this branch deploys to production. Every other branch is a preview. Changing the branch deploys nothing: the next push to it, or a sync, does. Only a project admin can change these.",
  },
  {
    key: "previews", title: "Preview Deployments", github: true, fields: ["previewsEnabled", "previewPatterns"],
    body: (d) => ({ previewBranches: { enabled: d.previewsEnabled === "on", patterns: d.previewPatterns!.split(",").map((p) => p.trim()).filter(Boolean) } }),
    lede: "A push to another branch, or a pull request, deploys that branch to its own preview address. A branch with its own domain always deploys. Applies at once. Only a project admin can change it.",
  },
];

function Field({ id, label, help, error, children }: { id: string; label: string; help?: ReactNode; error?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label className="label" htmlFor={id}>{label}</label>
      {children}
      {error ? <span className="field-error" id={`${id}-error`}>{error}</span> : help && <span className="help">{help}</span>}
    </div>
  );
}

export function AppSettings({ projectRef, appRef }: { projectRef: string; appRef: string }) {
  const scope = useAppScope(projectRef, appRef);
  const [app, setApp] = useState<App>();
  const [draft, setDraft] = useState<Draft>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ group: string; problem: Problem } | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { if (scope.data) { setApp(scope.data.app); setDraft(fromApp(scope.data.app)); } }, [scope.data]);

  const project = scope.data?.project;
  const saved = app ? fromApp(app) : {};
  const set = (k: string) => (e: { target: { value: string } }) => { setDraft((d) => ({ ...d, [k]: e.target.value })); setErrors((x) => ({ ...x, [k]: "" })); };
  const input = (k: string, extra: { mono?: boolean; numeric?: boolean; placeholder?: string } = {}) => (
    <input className={`input${extra.mono ? " mono" : ""}${extra.numeric ? " input-num" : ""}`} id={k} value={draft[k] ?? ""} onChange={set(k)} placeholder={extra.placeholder}
      inputMode={extra.numeric ? "decimal" : undefined} autoComplete="off" aria-invalid={!!errors[k] || undefined} aria-describedby={errors[k] ? `${k}-error` : undefined} />
  );

  const save = async (g: (typeof groups)[number]) => {
    if (!project || !app) return;
    setSaving(g.key);
    setProblem(null);
    try {
      const res = await api.appsUpdate({ params: { project: project.id, app: app.id }, body: g.body(draft) });
      const { note } = res;
      setApp(res);
      setDraft((d) => ({ ...d, ...Object.fromEntries(g.fields.map((f) => [f, fromApp(res)[f]!])) }));
      setNotes((n) => ({ ...n, [g.key]: res.appliesOnNextDeploy ? note ?? "" : "" }));
      toast(note ?? `${g.title} saved.`);
    } catch (e) {
      const issues = isNomadApiError(e) ? e.detailFor("validation_failed")?.issues ?? [] : [];
      const byField: Record<string, string> = {};
      // path is dotted: "buildSettings.buildTimeoutMinutes"
      for (const i of issues) { const leaf = String(i.path).split(".").at(-1) ?? ""; if (g.fields.includes(leaf)) byField[leaf] = i.message; }
      setErrors((x) => ({ ...x, ...byField }));
      if (Object.keys(byField).length === 0) setProblem({ group: g.key, problem: problemOf(e) });
    }
    setSaving(null);
  };

  const saveForks = async (next: boolean) => {
    if (!project || !app) return;
    setSaving("forks");
    setProblem(null);
    try {
      const res = await api.appsUpdate({ params: { project: project.id, app: app.id }, body: { previewsFromForks: next } });
      setApp(res);
      toast(res.note ?? `Previews from forks are ${next ? "on" : "off"}.`);
    } catch (e) { setProblem({ group: "forks", problem: problemOf(e) }); }
    setSaving(null);
  };

  const fields: Record<string, ReactNode> = {
    name: <Field id="name" label="Name" error={errors.name}>{input("name")}</Field>,
    port: <Field id="port" label="Port" help={<>The server sets <span className="mono">PORT</span> to this. Your app must listen on it, on 0.0.0.0.</>} error={errors.port}>{input("port", { mono: true, numeric: true })}</Field>,
    healthCheckPath: <Field id="healthCheckPath" label="Health check path" help="Asked for once a second for up to 60 seconds after the container starts." error={errors.healthCheckPath}>{input("healthCheckPath", { mono: true, placeholder: "/" })}</Field>,
    memoryLimitMb: <Field id="memoryLimitMb" label="Memory (MB)" help="The running app is stopped if it goes over this." error={errors.memoryLimitMb}>{input("memoryLimitMb", { mono: true, numeric: true })}</Field>,
    cpuLimit: <Field id="cpuLimit" label="CPU (cores)" error={errors.cpuLimit}>{input("cpuLimit", { mono: true, numeric: true })}</Field>,
    skewProtectionMinutes: <Field id="skewProtectionMinutes" label="Skew Protection (minutes)" help="Next.js apps: after a deploy the version before it keeps running this long, so tabs opened on it keep working. 0 turns it off." error={errors.skewProtectionMinutes}>{input("skewProtectionMinutes", { mono: true, numeric: true })}</Field>,
    rollbackVersionsKept: <Field id="rollbackVersionsKept" label="Rollback versions kept" help="How many earlier versions that were live keep their image, so you can roll back to them (1 to 50). Older ones are removed to save disk space." error={errors.rollbackVersionsKept}>{input("rollbackVersionsKept", { mono: true, numeric: true })}</Field>,
    builder: (
      <Field id="builder" label="Builder" error={errors.builder}>
        <div className="select select-block"><select id="builder" value={draft.builder} onChange={set("builder")}><option value="auto">Automatic: detect the framework</option><option value="dockerfile">Dockerfile in the root directory</option></select></div>
      </Field>
    ),
    rootDirectory: <Field id="rootDirectory" label="Root directory" help="Relative to the uploaded folder. . is the top." error={errors.rootDirectory}>{input("rootDirectory", { mono: true })}</Field>,
    installCommand: <Field id="installCommand" label="Install command" error={errors.installCommand}>{input("installCommand", { mono: true, placeholder: "Automatic" })}</Field>,
    buildCommand: <Field id="buildCommand" label="Build command" error={errors.buildCommand}>{input("buildCommand", { mono: true, placeholder: "Automatic" })}</Field>,
    startCommand: <Field id="startCommand" label="Start command" error={errors.startCommand}>{input("startCommand", { mono: true, placeholder: "Automatic" })}</Field>,
    buildMemoryLimitMb: <Field id="buildMemoryLimitMb" label="Build memory (MB)" help={`Empty means ${defaultBuildMemoryLimitMb.toLocaleString("en-US")} MB. The server needs this much free while it builds.`} error={errors.buildMemoryLimitMb}>{input("buildMemoryLimitMb", { mono: true, numeric: true, placeholder: String(defaultBuildMemoryLimitMb) })}</Field>,
    buildTimeoutMinutes: <Field id="buildTimeoutMinutes" label="Build timeout (minutes)" help={`Empty means ${defaultBuildTimeoutMinutes} minutes.`} error={errors.buildTimeoutMinutes}>{input("buildTimeoutMinutes", { mono: true, numeric: true, placeholder: String(defaultBuildTimeoutMinutes) })}</Field>,
    productionBranch: <Field id="productionBranch" label="Branch" error={errors.productionBranch}>{input("productionBranch", { mono: true, placeholder: "main" })}</Field>,
    deployOnPush: (
      <label className="choice-row" htmlFor="deployOnPush">
        <span className="choice-text"><span className="label">Deploy on push</span><span className="help">Off: a push to the production branch builds nothing. Deploy it with Sync on the app's overview.</span></span>
        <input className="switch" id="deployOnPush" type="checkbox" role="switch" checked={draft.deployOnPush === "on"} onChange={(e) => set("deployOnPush")({ target: { value: e.target.checked ? "on" : "off" } })} />
      </label>
    ),
    previewsEnabled: (
      <label className="choice-row" htmlFor="previewsEnabled">
        <span className="choice-text"><span className="label">Branch previews</span><span className="help">Off: only a branch with its own domain gets a preview.</span></span>
        <input className="switch" id="previewsEnabled" type="checkbox" role="switch" checked={draft.previewsEnabled === "on"} onChange={(e) => set("previewsEnabled")({ target: { value: e.target.checked ? "on" : "off" } })} />
      </label>
    ),
    previewPatterns: <Field id="previewPatterns" label="Branches" help={<>Comma-separated. Empty means every branch. <span className="mono">*</span> matches anything, including <span className="mono">/</span>. <span className="mono">!</span> leaves branches out, for example <span className="mono">*, !dependabot/*</span>.</>} error={errors.previewPatterns}>{input("previewPatterns", { mono: true, placeholder: "Every branch" })}</Field>,
  };

  return (
    <Shell nav="Settings" project={project} app={app ?? scope.data?.app} title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Settings</h1><p className="lede">Changes apply on the next deploy. The running version keeps the settings it started with.</p></div></div>
      {scope.error && <ProblemNote problem={scope.error} className="mb-4" />}
      {!app ? scope.loading && <Skeleton rows={4} /> : (
        <div className="stack-6">
          {groups.filter((g) => !g.github || app.source.type === "github").map((g) => {
            const dirty = g.fields.some((f) => (draft[f] ?? "") !== (saved[f] ?? ""));
            return (
              <form className="card" key={g.key} aria-labelledby={`${g.key}-title`} onSubmit={(e) => { e.preventDefault(); void save(g); }}>
                <div className="card-body stack-4">
                  <div><h2 className="settings-title" id={`${g.key}-title`}>{g.title}</h2><p className="help">{g.lede}</p></div>
                  <div className={g.fields.length > 1 ? "field-grid" : ""}>{g.fields.map((f) => <div key={f} className={f.endsWith("Command") || f === "builder" || f === "rootDirectory" || f.startsWith("preview") || f === "deployOnPush" ? "field-wide" : ""}>{fields[f]}</div>)}</div>
                  {problem?.group === g.key && <ProblemNote problem={problem.problem} />}
                  {notes[g.key] && <div className="note-info"><Icon name="info" className="icon-sm" /><span>{notes[g.key]} Run <span className="mono">{redeployCommand}</span> to apply it now.</span></div>}
                </div>
                <div className="card-foot">
                  <span>{dirty ? "Unsaved changes" : "Saved"}</span>
                  <div className="card-actions">
                    {dirty && <button className="btn" type="button" onClick={() => setDraft((d) => ({ ...d, ...Object.fromEntries(g.fields.map((f) => [f, saved[f]!])) }))}>Reset</button>}
                    <button className="btn btn-primary" type="submit" disabled={!dirty || saving === g.key}>{saving === g.key ? "Saving…" : "Save"}</button>
                  </div>
                </div>
              </form>
            );
          })}
          {app.source.type === "github" && (
            <section className="card" aria-labelledby="forks-title">
              <label className="choice-row" htmlFor="forks">
                <span className="choice-text">
                  <span className="settings-title" id="forks-title">Previews from forks</span>
                  <span className="help">Build a preview for a pull request from a fork of the repository. A fork's code then runs with this app's preview variables, so leave this off unless you trust who can open pull requests. Only a project admin can change it.</span>
                </span>
                <input className="switch" id="forks" type="checkbox" role="switch" checked={app.previewsFromForks} disabled={saving === "forks"} onChange={(e) => void saveForks(e.target.checked)} />
              </label>
              {problem?.group === "forks" && <div className="card-body"><ProblemNote problem={problem.problem} /></div>}
            </section>
          )}
          {project && <RolloutSettingsCard scope={{ project: project.id, app: app.id }} />}
          {project && <DangerCard title="Delete App" body="Stops the app and removes it with its deployments, images, logs and build cache. Its address stops answering." action="Delete App" onClick={() => setDeleting(true)} />}
          {deleting && project && (
            <PlanDialog title="Delete App" danger confirmName={app.slug} submitLabel="Delete App" busyLabel="Deleting…" onClose={() => setDeleting(false)}
              lede={<>Delete <b>{app.name}</b> from {project.name}: its container, deployments, images and logs.</>}
              plan={(signal) => api.appsDelete({ params: { project: project.id, app: app.id }, dryRun: true, signal })}
              run={async () => { await api.appsDelete({ params: { project: project.id, app: app.id }, timeoutMs: 120_000 }); toast(`${app.name} is deleted.`); navigate(projectPath(project), { replace: true }); }} />
          )}
        </div>
      )}
    </Shell>
  );
}
