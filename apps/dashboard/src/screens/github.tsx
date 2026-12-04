import { useState } from "react";
import type { App } from "@onenomad/schema/entities/app";
import type { GithubRepository, GitConnectionStatus } from "@onenomad/schema/entities/git-connection";
import type { Project } from "@onenomad/schema/entities/project";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { navigate } from "../router.tsx";
import { useSession } from "../session.tsx";
import { Dialog, Icon, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { deploymentPath } from "./parts.tsx";

// GitHub (F5). The server registers its own GitHub App through GitHub's manifest flow. The browser steps are the server's
// own page, /github/connect (it starts the flow for the signed-in owner and posts the manifest form to GitHub), so "Connect
// GitHub" is a link to it. Everything else is the API: the status, the repositories, import, sync and disconnect.

export const connectPath = "/github/connect";

const selection = (s: "all" | "selected") => (s === "all" ? "All repositories" : "Selected repositories");

/** The connect button for the owner, or why it is not offered. */
export function ConnectGitHub({ status, primary = true }: { status: GitConnectionStatus; primary?: boolean }) {
  const { user } = useSession();
  if (!user.isOwner) return <p className="help">Only the owner can connect GitHub. Ask them to do it from Settings.</p>;
  if (status.needsHttps) {
    return (
      <div className="stack-2">
        <button className="btn" type="button" disabled aria-describedby="gh-https"><Icon name="git-branch" />Connect GitHub</button>
        <p className="help" id="gh-https">GitHub only sends events to an https address, and this server's public address is not https yet. Give the server a domain or an https address first.</p>
      </div>
    );
  }
  return <a className={`btn${primary ? " btn-primary" : ""}`} href={connectPath}><Icon name="git-branch" />Connect GitHub</a>;
}

function DisconnectDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [done, setDone] = useState<{ note: string; settingsUrl: string }>();
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try { const r = await api.githubDisconnect(); setDone({ note: r.note, settingsUrl: r.settingsUrl }); onDone(); } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  if (done) {
    return (
      <Dialog title="GitHub Disconnected" onClose={onClose} onSubmit={onClose} foot={<><span /><button className="btn btn-primary" type="submit">Done</button></>}
        lede={done.note}>
        <a className="btn" href={done.settingsUrl} target="_blank" rel="noreferrer">Open the app's settings on GitHub<Icon name="arrow-up-right" className="icon-sm" /></a>
      </Dialog>
    );
  }
  return (
    <Dialog title="Disconnect GitHub" onClose={onClose} onSubmit={() => { if (!busy) void go(); }}
      lede="This removes the connection and its installations from this server. Apps already imported keep their deployed versions."
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-danger-solid" type="submit" disabled={busy}>{busy ? "Disconnecting…" : "Disconnect"}</button></>}>
      <div className="note-info"><Icon name="info" className="icon-sm" /><span>The GitHub App itself stays on GitHub. Delete it there afterwards, from its settings page, which the next step links to.</span></div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** Connection status, installations and the owner's connect and disconnect. In Settings. */
export function GitHubCard() {
  const { user } = useSession();
  const status = useLoad((signal) => api.githubStatus({ signal }), []);
  const [disconnecting, setDisconnecting] = useState(false);
  const s = status.data;
  return (
    <section className="card" aria-labelledby="gh-title">
      {disconnecting && <DisconnectDialog onClose={() => setDisconnecting(false)} onDone={status.reload} />}
      <div className="card-body stack-4">
        <div><h2 className="settings-title" id="gh-title">GitHub</h2><p className="help">Import repositories as apps and deploy a branch's latest commit. This server registers its own GitHub App, so nothing is shared with anyone else.</p></div>
        {status.error && <ProblemNote problem={status.error} />}
        {!s ? status.loading && <Skeleton rows={2} /> : !s.connected || !s.connection ? (
          <div className="stack-4">
            <div className="medium">Not connected</div>
            <ConnectGitHub status={s} />
          </div>
        ) : (
          <div className="stack-4">
            <div className="actor"><Icon name="circle-check" className="icon-sm" /><span className="medium">Connected as</span><a className="ulink" href={s.connection.htmlUrl} target="_blank" rel="noreferrer">{s.connection.name}</a></div>
            <div>
              <div className="label mb-2">Installations</div>
              {s.installations.length === 0 ? (
                <div className="empty">GitHub can see nothing yet. Install the app on an account or on some repositories.</div>
              ) : (
                <div className="list">
                  {s.installations.map((i) => (
                    <div className="list-row repo-row" key={i.id}>
                      <div className="actor truncate"><Icon name="git-branch" className="icon-sm" /><span className="row-title truncate">{i.account.login}</span><span className="fg-2">{i.account.type}</span></div>
                      <span className="badge badge-neutral">{selection(i.repositorySelection)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="btn-row">
              <a className="btn" href={s.connection.installUrl} target="_blank" rel="noreferrer">Install on more repositories<Icon name="arrow-up-right" className="icon-sm" /></a>
              <a className="btn btn-ghost" href={s.connection.settingsUrl} target="_blank" rel="noreferrer">App settings on GitHub<Icon name="arrow-up-right" className="icon-sm" /></a>
            </div>
          </div>
        )}
      </div>
      {s?.connected && (
        <div className="card-foot">
          <span>{user.isOwner ? "Disconnecting leaves the app on GitHub: delete it there too." : "Only the owner can disconnect GitHub."}</span>
          {user.isOwner && <button className="btn btn-danger" type="button" onClick={() => setDisconnecting(true)}>Disconnect</button>}
        </div>
      )}
    </section>
  );
}

/** A step on the empty Projects screen: connect now, or see that it is. */
export function GitHubStep() {
  const status = useLoad((signal) => api.githubStatus({ signal }), []);
  const s = status.data;
  if (!s) return null;
  return (
    <li data-done={s.connected ? "" : undefined}>
      <span className="tick" aria-hidden={s.connected ? undefined : true}>{s.connected && <Icon name="check" className="icon-xs" />}</span>
      <div>
        <div className="item-title">{s.connected ? "GitHub connected" : "Connect GitHub (optional)"}</div>
        {s.connected
          ? <div className="item-body">{s.connection?.name}. Create a project, then import a repository into it.</div>
          : <><div className="item-body">Deploy a repository's branches, and each branch to its own preview address.</div><div className="mt-2"><ConnectGitHub status={s} primary={false} /></div></>}
      </div>
    </li>
  );
}

/** Pick a repository the connection can see, a branch, a root directory and a name; the first deploy starts at once and is followed on its own page. */
export function ImportDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const loaded = useLoad(async (signal) => {
    const status = await api.githubStatus({ signal });
    return { status, repos: status.connected ? (await api.githubRepositories({ signal })).items : [] };
  }, []);
  const [repo, setRepo] = useState("");
  const [branch, setBranch] = useState("");
  const [root, setRoot] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const repos = loaded.data?.repos ?? [];
  const picked: GithubRepository | undefined = repos.find((r) => r.fullName === repo) ?? repos[0];
  const status = loaded.data?.status;

  const go = async () => {
    if (!picked) return;
    setBusy(true);
    setProblem(undefined);
    try {
      const r = await api.appsImport({ params: { project: project.id }, body: {
        repository: picked.fullName,
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(branch.trim() ? { branch: branch.trim() } : {}),
        ...(root.trim() && root.trim() !== "." ? { rootDirectory: root.trim() } : {}),
      } });
      toast(`${r.app.name} is imported. Its first deploy has started.`);
      navigate(deploymentPath(project, r.app, r.deployment.id));
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };

  return (
    <Dialog title="Import from GitHub" wide onClose={onClose} onSubmit={() => { if (picked && !busy) void go(); }}
      lede={<>Create an app in <b>{project.name}</b> from a repository and deploy its production branch's latest commit.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={!picked || busy}>{busy ? "Importing…" : "Import and Deploy"}</button></>}>
      {loaded.error && <ProblemNote problem={loaded.error} />}
      {loaded.loading && !loaded.data && !loaded.error && <div className="fg-2">Loading your repositories…</div>}
      {status && !status.connected && (
        <div className="stack-4">
          <div className="medium">GitHub is not connected</div>
          <ConnectGitHub status={status} />
        </div>
      )}
      {status?.connected && repos.length === 0 && (
        <div className="stack-2">
          <div className="medium">No repositories yet</div>
          <div className="fg-2">The GitHub App cannot see any repository. {status.connection && <a className="link" href={status.connection.installUrl} target="_blank" rel="noreferrer">Install it on an account or on some repositories</a>}, then open this again.</div>
        </div>
      )}
      {status?.connected && repos.length > 0 && picked && (
        <>
          <div className="field">
            <label className="label" htmlFor="gh-repo">Repository</label>
            <div className="select select-block">
              <select id="gh-repo" value={picked.fullName} onChange={(e) => { setRepo(e.target.value); setBranch(""); setName(""); }}>
                {repos.map((r) => <option key={`${r.installationId}/${r.id}`} value={r.fullName}>{r.fullName}{r.private ? " (private)" : ""}</option>)}
              </select>
            </div>
          </div>
          <div className="field-grid">
            <div className="field">
              <label className="label" htmlFor="gh-branch">Production branch</label>
              <input className="input mono" id="gh-branch" autoComplete="off" spellCheck={false} placeholder={picked.defaultBranch} value={branch} onChange={(e) => setBranch(e.target.value)} />
              <span className="help">Empty means the default branch, <span className="mono">{picked.defaultBranch}</span>. Other branches get previews.</span>
            </div>
            <div className="field">
              <label className="label" htmlFor="gh-root">Root directory</label>
              <input className="input mono" id="gh-root" autoComplete="off" spellCheck={false} placeholder="." value={root} onChange={(e) => setRoot(e.target.value)} />
              <span className="help">The folder to build. <span className="mono">.</span> is the top of the repository.</span>
            </div>
            <div className="field field-wide">
              <label className="label" htmlFor="gh-name">App name</label>
              <input className="input" id="gh-name" autoComplete="off" placeholder={picked.fullName.split("/")[1]} maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
            </div>
          </div>
        </>
      )}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** Deploy the latest commit of the production branch of a git app. The API refuses (409) when it is already live unless forced. */
export function SyncDialog({ project, app, onClose }: { project: Project; app: App; onClose: () => void }) {
  const [force, setForce] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const branch = app.source.type === "github" ? app.source.branch : "";
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const d = await api.appsSync({ params: { project: project.id, app: app.id }, body: force ? { force: true } : {} });
      navigate(deploymentPath(project, app, d.id));
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="Sync" onClose={onClose} onSubmit={() => { if (!busy) void go(); }}
      lede={<>Deploy the latest commit of <span className="mono">{branch}</span>. Traffic stays on the live version until the new one passes its health check.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "Starting…" : "Sync"}</button></>}>
      <label className="choice"><input className="check" type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /><span className="choice-text"><span className="choice-title">Deploy even if it is already live</span><span className="help">Without this, a commit that is already live is refused.</span></span></label>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}
