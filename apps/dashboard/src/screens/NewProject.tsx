import { useEffect, useState, type KeyboardEvent } from "react";
import { brand } from "@onenomad/schema/brand";
import type { GithubRepository, GitConnectionStatus } from "@onenomad/schema/entities/git-connection";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { highlightParts, moveIndex, timeSince } from "../new-project.ts";
import { Link, navigate, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { Avatar, Cmd, Icon, Learn, ProblemNote, Skeleton } from "../ui.tsx";
import { NewAppDialog, NewProjectDialog } from "./dialogs.tsx";
import { ConnectGitHub } from "./github.tsx";
import "../new-project.css";

// "Add New → Project", as Vercel's New Project page: import a Git repository (connect GitHub right here the first time) beside
// deploying from a terminal. With `?project=<slug>` the same page adds an app to that project. Import leads to ImportProject.

// shortcut: the dropdown holds the 50 most recently pushed matches, no paging; keep typing narrows it (page through with `cursor` if people ask).
const LIMIT = 50;

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/** The repositories of one account matching a search, newest push first. */
function useRepositories(installation: number | undefined, q: string) {
  const [state, setState] = useState<{ items: GithubRepository[]; more: boolean; loading: boolean; error?: Problem }>({ items: [], more: false, loading: true });
  useEffect(() => {
    const ac = new AbortController();
    setState((s) => ({ ...s, loading: true, error: undefined }));
    api.githubRepositories({ query: { ...(installation ? { installation } : {}), ...(q ? { q } : {}), limit: LIMIT }, signal: ac.signal }).then(
      (r) => { if (!ac.signal.aborted) setState({ items: r.items, more: r.nextCursor !== null, loading: false }); },
      (e: unknown) => { if (!ac.signal.aborted) setState({ items: [], more: false, loading: false, error: problemOf(e) }); },
    );
    return () => ac.abort();
  }, [installation, q]);
  return state;
}

const installPath = (here: string) => `/github/install?next=${encodeURIComponent(here)}`;
const AdjustPermissions = ({ here }: { here: string }) => <a className="link" href={installPath(here)}>Adjust GitHub App Permissions →</a>;

function Highlight({ text, q }: { text: string; q: string }) {
  return <>{highlightParts(text, q).map((p, i) => p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>)}</>;
}

// Vercel-like search: typing narrows the list; picking a repository goes straight to Configure (no separate Import button).
function Picker({ status, here, projectRef }: { status: GitConnectionStatus; here: string; projectRef: string | null }) {
  const [installation, setInstallation] = useState(status.installations[0]?.installationId);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const dq = useDebounced(q.trim(), 200);
  const repos = useRepositories(installation, dq);
  const account = status.installations.find((i) => i.installationId === installation);
  const importTo = (r: GithubRepository) =>
    `/new/import?repository=${encodeURIComponent(r.fullName)}&installation=${r.installationId}${projectRef ? `&project=${encodeURIComponent(projectRef)}` : ""}`;
  const optionId = (i: number) => `repo-option-${i}`;
  const busy = repos.loading || q.trim() !== dq;
  const showing = !busy && !repos.error;

  useEffect(() => setActive(0), [repos.items]);
  useEffect(() => { if (open) document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" }); }, [active, open]);

  if (status.installations.length === 0) {
    return (
      <div className="empty">
        <div className="medium">GitHub can see no repositories yet</div>
        <p className="fg-2">Install the GitHub App on an account, or on the repositories you want to deploy.</p>
        <div className="mt-2"><AdjustPermissions here={here} /></div>
      </div>
    );
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActive((a) => moveIndex(a, repos.items.length, e.key as "ArrowDown" | "ArrowUp"));
    } else if (e.key === "Enter" && open && showing && repos.items[active]) {
      e.preventDefault();
      navigate(importTo(repos.items[active]!));
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      setOpen(false);
    }
  };
  return (
    <div className="stack-4">
      <div className="repo-bar">
        {status.installations.length > 1 && (
          <div className="repo-account">
            {account && <Avatar id={account.account.login} src={account.account.avatarUrl} />}
            <div className="select">
              <select aria-label="GitHub account" value={installation} onChange={(e) => setInstallation(Number(e.target.value))}>
                {status.installations.map((i) => <option key={i.id} value={i.installationId}>{i.account.login}</option>)}
              </select>
            </div>
          </div>
        )}
        <div className="grow combo" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
          <div className="search">
          <Icon name="search" />
          <input
            className="input" type="text" role="combobox" placeholder="Search your repositories…" aria-label="Search your repositories" autoComplete="off" spellCheck={false}
            aria-expanded={open} aria-controls="repo-listbox" aria-autocomplete="list" aria-activedescendant={open && showing && repos.items[active] ? optionId(active) : undefined}
            value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onClick={() => setOpen(true)} onKeyDown={onKeyDown}
          />
          </div>
          {open && (
            <div className="menu combo-menu">
              <ul id="repo-listbox" role="listbox" aria-label="Repositories" className="combo-list">
                {showing && repos.items.map((r, i) => (
                  <li
                    key={`${r.installationId}/${r.id}`} id={optionId(i)} role="option" aria-selected={i === active} className="combo-option"
                    onMouseDown={(e) => e.preventDefault()} onMouseMove={() => setActive(i)} onClick={() => navigate(importTo(r))}
                  >
                    <Avatar id={r.owner.login} src={r.owner.avatarUrl} />
                    <span className="repo-name">
                      <span className="row-title truncate"><Highlight text={r.fullName} q={dq} /></span>
                      {r.private && <span className="repo-lock" role="img" aria-label="Private repository" title="Private repository"><Icon name="lock" className="icon-sm" /></span>}
                    </span>
                    <span className="fg-2 nowrap text-sm" title={r.pushedAt ?? undefined}>{timeSince(r.pushedAt)}</span>
                  </li>
                ))}
              </ul>
              {busy && <div className="menu-note">Loading…</div>}
              {!busy && repos.error && <div className="menu-note"><ProblemNote problem={repos.error} /></div>}
              {showing && repos.items.length === 0 && (
                <div className="menu-note">
                  <div className="medium">No repositories found</div>
                  <p className="fg-2">{dq ? <>None of {account?.account.login}'s repositories match “{dq}”.</> : <>The GitHub App cannot see any repository of {account?.account.login}.</>}</p>
                  <AdjustPermissions here={here} />
                </div>
              )}
              {showing && repos.more && <div className="menu-note">Showing the {LIMIT} most recently pushed. Keep typing to narrow.</div>}
            </div>
          )}
        </div>
      </div>
      <div className="sr-only" role="status" aria-live="polite">{open && showing ? `${repos.items.length}${repos.more ? "+" : ""} ${repos.items.length === 1 ? "repository" : "repositories"} found` : ""}</div>
      <p className="help">Missing a repository? <AdjustPermissions here={here} /></p>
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
        <p className="fg-2 mb-2">Connect it over MCP at this address, with a <Link className="link" to="/account/tokens?new=1">token</Link>.</p>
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
            : "To deploy a new project, import an existing Git repository, or deploy from your terminal."} <Learn topic="apps" /></p>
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
