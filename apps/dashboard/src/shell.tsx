import { useEffect, useRef, useState, type ReactNode } from "react";
import { brand } from "@onenomad/schema/brand";
import type { App } from "@onenomad/schema/entities/app";
import type { Project } from "@onenomad/schema/entities/project";
import { api } from "./api.ts";
import { Link, navigate, useLocation } from "./router.tsx";
import { useSession } from "./session.tsx";
import { Avatar, CampfireMark, Icon } from "./ui.tsx";

// The Vercel-style shell from design/prototype/shell.js: a 240px sidebar, a 48px top bar, pill subtabs.
// Only sections whose API exists are in the sidebar (no dead links); the later ones arrive with their phases.

export const appPath = (p: { slug: string }, a: { slug: string }) => `/projects/${encodeURIComponent(p.slug)}/apps/${encodeURIComponent(a.slug)}`;
export const projectPath = (p: { slug: string }) => `/projects/${encodeURIComponent(p.slug)}`;

// The apps of a project, up to two: one means the project shows that app's tabs directly (no Apps layer). Kept for the session so the sidebar does not flicker between screens.
const appsOfProject = new Map<string, App[]>();
function useProjectApps(project?: Project): App[] | undefined {
  const [apps, setApps] = useState(project && appsOfProject.get(project.id));
  useEffect(() => {
    if (!project) return;
    setApps(appsOfProject.get(project.id));
    const ac = new AbortController();
    api.appsList({ params: { project: project.id }, query: { limit: 2 }, signal: ac.signal }).then((r) => { appsOfProject.set(project.id, r.items); setApps(r.items); }, () => {});
    return () => ac.abort();
  }, [project?.id]);
  return apps;
}

// Whether a DNS provider is connected, which is what puts "DNS" in the account sidebar (the owner's only: nobody else may read the connections). Asked once per
// screen; the Settings card says so at once when it connects the first one or disconnects the last.
let hasDns: boolean | undefined;
export function announceDns(has: boolean): void {
  hasDns = has;
  window.dispatchEvent(new Event("dns-nav"));
}
function useHasDns(isOwner: boolean): boolean {
  const [has, setHas] = useState(isOwner && hasDns === true);
  useEffect(() => {
    if (!isOwner) return;
    const ac = new AbortController();
    api.dnsConnectionsList({ signal: ac.signal }).then((r) => { hasDns = r.items.length > 0; setHas(hasDns); }, () => {});
    const heard = () => setHas(hasDns === true);
    window.addEventListener("dns-nav", heard);
    return () => { ac.abort(); window.removeEventListener("dns-nav", heard); };
  }, [isOwner]);
  return isOwner && has;
}

export interface Crumb { label: string; to?: string; mono?: boolean }

export interface ShellProps {
  nav: string;
  project?: Project;
  app?: App;
  title?: string;
  crumbs?: Crumb[];
  subtabs?: { label: string; to: string }[];
  action?: ReactNode;
  narrow?: boolean;
  children: ReactNode;
}

function ProjectSwitcher({ project, app }: { project?: Project; app?: App }) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    api.projectsList({ query: { limit: 100 } }).then((r) => setProjects(r.items), () => setProjects([]));
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  const go = (to: string) => { setOpen(false); navigate(to); };
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="scope" type="button" aria-haspopup="menu" aria-expanded={open} aria-label="Switch project" onClick={() => setOpen(!open)}>
        {project
          ? <><span className="tile tile-sm" aria-hidden="true">{project.name.charAt(0).toUpperCase()}</span><span className="truncate">{project.name}</span></>
          : <span>All Projects</span>}
        {app && <><span className="scope-sep" aria-hidden="true" /><span>{app.slug}</span></>}
        <Icon name="chevrons-up-down" className="icon-sm" />
      </button>
      {open && (
        <div className="menu menu-left" role="menu">
          <button role="menuitem" type="button" onClick={() => go("/")}><Icon name="layout-grid" className="icon-sm" />All Projects</button>
          <hr />
          {projects === null && <div className="menu-note">Loading…</div>}
          {projects?.length === 0 && <div className="menu-note">No projects yet</div>}
          {projects?.map((p) => (
            <button key={p.id} role="menuitem" type="button" aria-current={p.id === project?.id || undefined} onClick={() => go(projectPath(p))}>
              <span className="tile tile-sm" aria-hidden="true">{p.name.charAt(0).toUpperCase()}</span><span className="truncate">{p.name}</span>
              {p.id === project?.id && <Icon name="check" className="icon-sm menu-check" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Shell({ nav, project, app, title, crumbs, subtabs, action, narrow, children }: ShellProps) {
  const { user, organisation } = useSession();
  const { path } = useLocation();
  const [drawer, setDrawer] = useState(false);
  const dns = useHasDns(user.isOwner);
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    const name = crumbs?.at(-1)?.label ?? title ?? nav;
    document.title = `${[...new Set([name, app?.slug, project?.name])].filter(Boolean).join(" · ")} · ${brand.productName}`;
  }, [crumbs, title, nav, app, project]);

  const apps = useProjectApps(project);
  const only = project && apps?.length === 1 ? apps[0] : undefined;
  const scoped = only ?? app;
  const base = project && scoped ? appPath(project, scoped) : "";
  const appTabs: [string, string, string][] = [["Deployments", "box", `${base}/deployments`], ["Previews", "git-branch", `${base}/previews`], ["Variables", "braces", `${base}/variables`], ["Domains", "globe", `${base}/domains`], ["Cron", "timer", `${base}/cron`], ["Observability", "activity", `${base}/observability`], ["Speed Insights", "chart-no-axes-column", `${base}/speed-insights`], ["Web Analytics", "eye", `${base}/analytics`], ["Logs", "scroll-text", `${base}/logs`]];
  const items: ([string, string, string] | 0)[] = project && only
    // One app: the project's tabs and the app's in one list, so there is no Apps layer. The app's own settings are "App Settings" here (see `current`).
    ? [["Overview", "house", projectPath(project)], ...appTabs, 0, ["Storage", "hard-drive", `${projectPath(project)}/storage`], ["Flags", "flag", `${projectPath(project)}/flags`], ["Firewall", "shield", `${projectPath(project)}/firewall`], ["Activity", "scroll-text", `${projectPath(project)}/activity`], ["Members", "users", `${projectPath(project)}/members`], 0, ["App Settings", "settings", `${base}/settings`], ["Settings", "settings", `${projectPath(project)}/settings`]]
    : app && project
      ? [["Overview", "house", appPath(project, app)], ...appTabs, 0, ["Settings", "settings", `${appPath(project, app)}/settings`]]
      : project
        ? [["Overview", "house", projectPath(project)], ["Apps", "layout-grid", `${projectPath(project)}/apps`], ["Storage", "hard-drive", `${projectPath(project)}/storage`], ["Flags", "flag", `${projectPath(project)}/flags`], ["Firewall", "shield", `${projectPath(project)}/firewall`], ["Activity", "scroll-text", `${projectPath(project)}/activity`], ["Members", "users", `${projectPath(project)}/members`], 0, ["Settings", "settings", `${projectPath(project)}/settings`]]
        : [["Projects", "layout-grid", "/"], ["Environment Variables", "braces", "/variables"], ["Domains", "globe", "/domains"], ...(dns ? [["DNS", "link", "/dns"] as [string, string, string]] : []), ["Storage", "hard-drive", "/storage"], ["Flags", "flag", "/flags"], ["Observability", "activity", "/observability"], ["Speed Insights", "chart-no-axes-column", "/speed-insights"], ["Web Analytics", "eye", "/analytics"], ["Log Drains", "scroll-text", "/log-drains"], 0, ["Activity", "scroll-text", "/activity"], ["Docs", "book-open", "/docs"], ["Settings", "settings", "/settings"]];
  const current = only && app && nav === "Settings" ? "App Settings" : nav;
  const back = app && project && !only ? { to: projectPath(project), label: project.name } : project ? { to: "/", label: "All Projects" } : null;

  const signOut = async () => {
    try { await api.authSignOut(); } finally { navigate("/login", { replace: true }); }
  };

  return (
    <div className={`app${drawer ? " nav-open" : ""}`} onClick={(e) => { if (drawer && !(e.target as Element).closest(".side, [data-menu]")) setDrawer(false); }}>
      <aside className="side" aria-label="Main">
        <Link className="ws" to="/" aria-label={`${organisation.name}, ${brand.productName} on ${location.host}`} title={location.host}>
          <CampfireMark /><span className="ws-name truncate">{organisation.name}</span>
        </Link>
        <nav className="nav" aria-label="Sections">
          {back && <><Link to={back.to}><Icon name="arrow-left" /><span className="truncate">{back.label}</span></Link><hr /></>}
          {items.map((n, i) => n === 0 ? <hr key={i} /> : (
            <Link key={n[0]} to={n[2]} aria-current={n[0] === current ? "page" : undefined}><Icon name={n[1]} /><span>{n[0]}</span></Link>
          ))}
        </nav>
        <div className="side-foot">
          <Avatar id={user.id} />
          <Link className="who truncate" to="/account" title={`${user.email}: Account Settings and access tokens`}>{user.email}</Link>
          <button className="btn btn-ghost btn-icon" type="button" aria-label="Sign out" title="Sign out" onClick={signOut}><Icon name="log-out" /></button>
        </div>
      </aside>
      <div className="main">
        <header className="top">
          <div className="top-left">
            <button className="btn btn-ghost btn-icon menu-btn" type="button" aria-label="Open menu" data-menu onClick={() => setDrawer(!drawer)}><Icon name="menu" /></button>
            <ProjectSwitcher project={project} app={app} />
          </div>
          <div className="top-title">
            {crumbs?.length
              ? crumbs.map((c, i) => i === crumbs.length - 1
                ? <span key={i} className={c.mono ? "mono" : ""}>{c.label}</span>
                : <span key={i} className="crumb-wrap">{c.to ? <Link className="crumb" to={c.to}>{c.label}</Link> : <span className="crumb">{c.label}</span>}<span className="sep" aria-hidden="true" /></span>)
              : <span>{title ?? nav}</span>}
          </div>
          <div className="top-actions">{action}</div>
        </header>
        {subtabs && (
          <nav className="subtabs" aria-label="Sections of this page">
            {subtabs.map((t) => <Link key={t.to} to={t.to} aria-current={t.to === path ? "page" : undefined}>{t.label}</Link>)}
          </nav>
        )}
        <main className={`content${narrow ? " content-narrow" : ""}`}>{children}</main>
      </div>
    </div>
  );
}
