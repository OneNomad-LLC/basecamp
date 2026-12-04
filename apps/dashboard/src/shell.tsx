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
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    const name = crumbs?.at(-1)?.label ?? title ?? nav;
    document.title = `${[...new Set([name, app?.slug, project?.name])].filter(Boolean).join(" · ")} · ${brand.productName}`;
  }, [crumbs, title, nav, app, project]);

  const items: ([string, string, string] | 0)[] = app && project
    ? [["Overview", "house", appPath(project, app)], ["Deployments", "box", `${appPath(project, app)}/deployments`], ["Previews", "git-branch", `${appPath(project, app)}/previews`], ["Variables", "braces", `${appPath(project, app)}/variables`], ["Domains", "globe", `${appPath(project, app)}/domains`], ["Cron", "timer", `${appPath(project, app)}/cron`], ["Observability", "activity", `${appPath(project, app)}/observability`], ["Speed Insights", "chart-no-axes-column", `${appPath(project, app)}/speed-insights`], ["Logs", "scroll-text", `${appPath(project, app)}/logs`], 0, ["Settings", "settings", `${appPath(project, app)}/settings`]]
    : project
      ? [["Apps", "layout-grid", projectPath(project)], ["Storage", "hard-drive", `${projectPath(project)}/storage`], ["Flags", "flag", `${projectPath(project)}/flags`],["Activity", "scroll-text", `${projectPath(project)}/activity`], ["Members", "users", `${projectPath(project)}/members`], 0, ["Settings", "settings", `${projectPath(project)}/settings`]]
      : [["Projects", "layout-grid", "/"], ["Environment Variables", "braces", "/variables"], ["Domains", "globe", "/domains"], ["Storage", "hard-drive", "/storage"], ["Flags", "flag", "/flags"], ["Observability", "activity", "/observability"], ["Speed Insights", "chart-no-axes-column", "/speed-insights"], 0, ["Activity", "scroll-text", "/activity"], ["Settings", "settings", "/settings"]];
  const back = app && project ? { to: projectPath(project), label: project.name } : project ? { to: "/", label: "All Projects" } : null;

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
            <Link key={n[0]} to={n[2]} aria-current={n[0] === nav ? "page" : undefined}><Icon name={n[1]} /><span>{n[0]}</span></Link>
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
