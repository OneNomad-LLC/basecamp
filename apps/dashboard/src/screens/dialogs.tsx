import { useState } from "react";
import type { App } from "@nomad-deploy/schema/entities/app";
import type { Project } from "@nomad-deploy/schema/entities/project";
import { api, problemOf, type Problem } from "../api.ts";
import { navigate } from "../router.tsx";
import { appPath, projectPath } from "../shell.tsx";
import { Dialog, ProblemNote } from "../ui.tsx";

/** projectsCreate: a name, and a slug the server derives when left blank. */
export function NewProjectDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const create = async () => {
    setBusy(true);
    try {
      const p = await api.projectsCreate({ body: { name: name.trim(), ...(slug.trim() ? { slug: slug.trim() } : {}) } });
      navigate(projectPath(p));
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="New Project" lede="A project holds apps. People and tokens can be limited to it." onClose={onClose} onSubmit={create}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !name.trim()}>Create Project</button></>}>
      <div className="field">
        <label className="label" htmlFor="project-name">Name</label>
        <input className="input" id="project-name" autoComplete="off" placeholder="Tidewater Bookings" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="project-slug">Slug <span className="fg-3">optional</span></label>
        <input className="input mono" id="project-slug" autoComplete="off" placeholder="made from the name" value={slug} onChange={(e) => setSlug(e.target.value)} />
        <span className="help">Commands and addresses use it. It cannot change later.</span>
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** appsCreate with the defaults the contract gives; the rest is set on the app's settings page. */
export function NewAppDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const [name, setName] = useState("");
  const [port, setPort] = useState("3000");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const create = async () => {
    setBusy(true);
    try {
      const a: App = await api.appsCreate({ params: { project: project.id }, body: { name: name.trim(), port: Number(port) } });
      navigate(appPath(project, a));
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="New App" lede={<>In <b>{project.name}</b>. Its slug comes from the name and cannot change.</>} onClose={onClose} onSubmit={create}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !name.trim()}>Create App</button></>}>
      <div className="field">
        <label className="label" htmlFor="app-name">Name</label>
        <input className="input" id="app-name" autoComplete="off" placeholder="web" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="app-port">Port</label>
        <input className="input mono input-num" id="app-port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} />
        <span className="help">The port your app listens on. The server sets <span className="mono">PORT</span> to it.</span>
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}
