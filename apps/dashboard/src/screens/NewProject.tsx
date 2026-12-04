import { useEffect, useState } from "react";
import { brand } from "@onenomad/schema/brand";
import type { GithubRepository, GitConnectionStatus } from "@onenomad/schema/entities/git-connection";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { timeSince } from "../new-project.ts";
import { Link, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { Avatar, Cmd, Icon, ProblemNote, Skeleton } from "../ui.tsx";
import { NewAppDialog, NewProjectDialog } from "./dialogs.tsx";
import { ConnectGitHub } from "./github.tsx";
import "../new-project.css";

// "Add New → Project", as Vercel's New Project page: import a Git repository (connect GitHub right here the first time) beside
// deploying from a terminal. With `?project=<slug>` the same page adds an app to that project. Import leads to ImportProject.

const PAGE = 20;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/** The repositories of one account matching a search, newest push first, a page at a time. */
function useRepositories(installation: number | undefined, q: string) {
  const [state, setState] = useState<{ items: GithubRepository[]; next: string | null; loading: boolean; more: boolean; error?: Problem }>({ items: [], next: null, loading: true, more: false });
  useEffect(() => {
    const ac = new AbortController();
    setState({ items: [], next: null, loading: true, more: false });
    api.githubRepositories({ query: { ...(installation ? { installation } : {}), ...(q ? { q } : {}), limit: PAGE }, signal: ac.signal }).then(
      (r) => { if (!ac.signal.aborted) setState({ items: r.items, next: r.nextCursor, loading: false, more: false }); },
      (e: unknown) => { if (!ac.signal.aborted) setState({ items: [], next: null, loading: false, more: false, error: problemOf(e) }); },
    );
    return () => ac.abort();
  }, [installation, q]);
  const loadMore = () => {
    if (!state.next || state.more) return;
    setState((s) => ({ ...s, more: true }));
    api.githubRepositories({ query: { ...(installation ? { installation } : {}), ...(q ? { q } : {}), limit: PAGE, cursor: state.next! } }).then(
      (r) => setState((s) => ({ ...s, items: [...s.items, ...r.items], next: r.nextCursor, more: false })),
      (e: unknown) => setState((s) => ({ ...s, more: false, error: problemOf(e) })),
    );
  };
  return { ...state, loadMore };
}

const installPath = (here: string) => `/github/install?next=${encodeURIComponent(here)}`;
const AdjustPermissions = ({ here }: { here: string }) => <a className="link" href={installPath(here)}>Adjust GitHub App Permissions →</a>;

function Picker({ status, here, projectRef }: { status: GitConnectionStatus; here: string; projectRef: string | null }) {
  const [installation, setInstallation] = useState(status.installations[0]?.installationId);
  const [q, setQ] = useState("");
  const dq = useDebounced(q.trim(), 250);
  const repos = useRepositories(installation, dq);
  const account = status.installations.find((i) => i.installationId === installation);
  const importTo = (r: GithubRepository) =>
    `/new/import?repository=${encodeURIComponent(r.fullName)}&installation=${r.installationId}${projectRef ? `&project=${encodeURIComponent(projectRef)}` : ""}`;

  if (status.installations.length === 0) {
    return (
      <div className="empty">
        <div className="medium">GitHub can see no repositories yet</div>
        <p className="fg-2">Install the GitHub App on an account, or on the repositories you want to deploy.</p>
        <div className="mt-2"><AdjustPermissions here={here} /></div>
      </div>
    );
  }
  return (
    <div className="stack-4">
      <div className="repo-bar">
        <div className="repo-account">
          {account && <Avatar id={account.account.login} src={account.account.avatarUrl} />}
          <div className="select">
            <select aria-label="GitHub account" value={installation} onChange={(e) => setInstallation(Number(e.target.value))}>
              {status.installations.map((i) => <option key={i.id} value={i.installationId}>{i.account.login}</option>)}
            </select>
          </div>
        </div>
        <div className="search grow">
          <Icon name="search" />
          <input className="input" type="search" placeholder="Search repositories" aria-label="Search repositories" autoComplete="off" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      {repos.error && <ProblemNote problem={repos.error} />}
      {repos.loading ? <Skeleton rows={5} /> : repos.items.length === 0 && !repos.error ? (
        <div className="empty">
          <div className="medium">No repositories found</div>
          <p className="fg-2">{dq ? <>None of {account?.account.login}'s repositories match “{dq}”.</> : <>The GitHub App cannot see any repository of {account?.account.login}.</>}</p>
          <div className="mt-2"><AdjustPermissions here={here} /></div>
        </div>
      ) : (
        <ul className="list repo-list" aria-label="Repositories">
          {repos.items.map((r) => (
            <li className="list-row repo-pick" key={`${r.installationId}/${r.id}`}>
              <Avatar id={r.owner.login} src={r.owner.avatarUrl} />
              <span className="repo-name">
                <span className="row-title truncate">{r.name}</span>
                {r.private && <span className="repo-lock" role="img" aria-label="Private repository" title="Private repository"><Icon name="lock" className="icon-sm" /></span>}
              </span>
              <span className="fg-2 nowrap text-sm" title={r.pushedAt ?? undefined}>{timeSince(r.pushedAt)}</span>
              <Link className="btn btn-primary" to={importTo(r)} aria-label={`Import ${r.fullName}`}>Import</Link>
            </li>
          ))}
        </ul>
      )}
      {repos.next && <button className="btn" type="button" disabled={repos.more} onClick={repos.loadMore}>{repos.more ? "Loading…" : "Load more"}</button>}
      {(repos.loading || repos.items.length > 0) && <p className="help">Missing a repository? <AdjustPermissions here={here} /></p>}
    </div>
  );
}

function ImportGit({ here, projectRef }: { here: string; projectRef: string | null }) {
  const { user } = useSession();
  const status = useLoad((signal) => api.githubStatus({ signal }), []);
  const s = status.data;
  if (status.error) return <ProblemNote problem={status.error} />;
  if (!s) return <Skeleton rows={4} />;
  if (!s.connected || !s.connection) {
    return (
      <div className="stack-4">
        <p>Connect GitHub to pick a repository. Each push to the branch you choose can then be deployed, and every other branch gets its own preview.</p>
        {user.isOwner ? (
          <div className="stack-2">
            <ConnectGitHub status={s} next={here} label="Continue with GitHub" />
            <p className="help">The first time, GitHub asks you to confirm creating this server's own GitHub App, then to choose the repositories it may see.</p>
          </div>
        ) : (
          <div className="note-info"><Icon name="info" className="icon-sm" /><span>GitHub is not connected yet. The owner of this server connects it once, from this page or from Settings; after that anyone who can deploy can import a repository.</span></div>
        )}
      </div>
    );
  }
  return <Picker status={s} here={here} projectRef={projectRef} />;
}

function Terminal({ slug }: { slug: string | null }) {
  const nd = brand.cliCommand;
  return (
    <div className="stack-4">
      <p className="fg-2">Deploy the folder you are in, without GitHub.</p>
      <Cmd prompt text={`${nd} login ${location.origin}`} />
      <Cmd prompt text={slug ? `${nd} deploy --project ${slug} --app web --create` : `${nd} deploy`} />
      <div>
        <div className="medium">Working with an agent?</div>
        <p className="fg-2 mb-2">Connect it over MCP at this address, with a <Link className="link" to="/tokens?new=1">token</Link>.</p>
        <Cmd text={`${location.origin}/mcp`} />
      </div>
    </div>
  );
}

export function NewProject() {
  const { query } = useLocation();
  const projectRef = query.get("project");
  const target = useLoad((signal) => (projectRef ? api.projectsGet({ params: { project: projectRef }, signal }) : Promise.resolve(undefined)), [projectRef]);
  const [empty, setEmpty] = useState(false);
  const project = target.data;
  const here = `/new${projectRef ? `?project=${encodeURIComponent(projectRef)}` : ""}`;
  const noun = projectRef ? "App" : "Project";

  return (
    <Shell nav={projectRef ? "Apps" : "Projects"} project={project} title={projectRef ? "Add App" : "New Project"}>
      {empty && (project ? <NewAppDialog project={project} onClose={() => setEmpty(false)} /> : <NewProjectDialog onClose={() => setEmpty(false)} />)}
      {target.error && <ProblemNote problem={target.error} className="mb-4" />}
      <div className="page-head">
        <div>
          <h1 className="h1">Let's build something new.</h1>
          <p className="lede">{project
            ? <>Add an app to <b>{project.name}</b>: import a Git repository, or deploy from your terminal.</>
            : "To deploy a new project, import an existing Git repository, or deploy from your terminal."}</p>
        </div>
      </div>
      <div className="new-grid">
        <section className="card" aria-labelledby="new-git">
          <div className="card-body stack-4">
            <h2 className="settings-title" id="new-git">Import Git Repository</h2>
            {projectRef && !project && !target.error ? <Skeleton rows={4} /> : <ImportGit here={here} projectRef={projectRef} />}
          </div>
        </section>
        <section className="card new-terminal" aria-labelledby="new-term">
          <div className="card-body stack-4">
            <h2 className="settings-title" id="new-term">Or deploy from your terminal</h2>
            <Terminal slug={project?.slug ?? null} />
          </div>
        </section>
      </div>
      <p className="foot-note"><span>Want a {noun.toLowerCase()} with nothing in it yet? <button className="link link-button" type="button" onClick={() => setEmpty(true)}>Create an empty {noun.toLowerCase()}</button>.</span></p>
    </Shell>
  );
}
