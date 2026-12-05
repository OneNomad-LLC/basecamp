import { useEffect, useState } from "react";
import type { Project } from "@onenomad/schema/entities/project";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { navigate } from "../router.tsx";
import { Shell } from "../shell.tsx";
import { ProblemNote, Skeleton, toast } from "../ui.tsx";
import { ChannelsCard } from "./notifications.tsx";
import { ProtectionCard } from "./ProtectionCard.tsx";
import { PlanDialog } from "./parts.tsx";

// A project's name (projectsUpdate; the slug never changes) and deleting it with everything in it (projectsDelete, the
// delete scope), confirmed by its dry run and by typing its slug.

export function DangerCard({ title, body, action, onClick }: { title: string; body: string; action: string; onClick: () => void }) {
  return (
    <section className="card card-danger" aria-label={title}>
      <div className="card-body stack-4">
        <div><h2 className="settings-title">{title}</h2><p className="help">{body}</p></div>
      </div>
      <div className="card-foot"><span>This cannot be undone.</span><button className="btn btn-danger" type="button" onClick={onClick}>{action}</button></div>
    </section>
  );
}

export function ProjectSettings({ projectRef }: { projectRef: string }) {
  const loaded = useLoad((signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]);
  const [project, setProject] = useState<Project>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [deleting, setDeleting] = useState(false);
  useEffect(() => { if (loaded.data) { setProject(loaded.data); setName(loaded.data.name); } }, [loaded.data]);

  const save = async () => {
    if (!project) return;
    setBusy(true);
    setProblem(undefined);
    try { const p = await api.projectsUpdate({ params: { project: project.id }, body: { name: name.trim() } }); setProject(p); setName(p.name); toast("Name saved."); }
    catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  const dirty = !!project && name.trim() !== project.name;

  return (
    <Shell nav="Settings" project={project} title="Settings" narrow>
      <div className="page-head"><div><h1 className="h1">Project Settings</h1>{project && <p className="lede"><span className="mono">{project.slug}</span></p>}</div></div>
      {loaded.error && <ProblemNote problem={loaded.error} className="mb-4" />}
      {!project ? loaded.loading && <Skeleton rows={2} /> : (
        <div className="stack-6">
          {deleting && (
            <PlanDialog title="Delete Project" danger confirmName={project.slug} submitLabel="Delete Project" busyLabel="Deleting…" onClose={() => setDeleting(false)}
              lede={<>Delete <b>{project.name}</b> and every app in it: their containers, deployments, images and logs.</>}
              plan={(signal) => api.projectsDelete({ params: { project: project.id }, dryRun: true, signal })}
              run={async () => { await api.projectsDelete({ params: { project: project.id }, timeoutMs: 120_000 }); toast(`${project.name} is deleted.`); navigate("/", { replace: true }); }} />
          )}
          <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }} aria-labelledby="name-title">
            <div className="card-body stack-4">
              <div><h2 className="settings-title" id="name-title">Name</h2><p className="help">Shown in the dashboard and the CLI. The slug in commands and addresses stays <span className="mono">{project.slug}</span>.</p></div>
              <div className="field">
                <label className="label" htmlFor="project-name">Name</label>
                <input className="input" id="project-name" maxLength={100} autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              {problem && <ProblemNote problem={problem} />}
            </div>
            <div className="card-foot">
              <span>{dirty ? "Unsaved changes" : "Saved"}</span>
              <button className="btn btn-primary" type="submit" disabled={!dirty || busy || !name.trim()}>{busy ? "Saving…" : "Save"}</button>
            </div>
          </form>
          <ProtectionCard project={project.id} />
          <ChannelsCard project={project.id} />
          <DangerCard title="Delete Project" body="Stops and removes every app in this project, with their deployments, images and logs. Tokens limited to it stop reaching it." action="Delete Project" onClick={() => setDeleting(true)} />
        </div>
      )}
    </Shell>
  );
}
