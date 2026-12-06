import type { ReactNode } from "react";
import type { Project } from "@onenomad/schema/entities/project";
import { api, useLoad } from "../api.ts";
import { projectFilter, withProjectFilter } from "../project-filter.ts";
import { navigate, useLocation } from "../router.tsx";
import { Shell } from "../shell.tsx";
import type { LearnTopic } from "../learn.ts";
import { Learn } from "../ui.tsx";

// The frame of the account-level pages (Environment Variables, Domains, Storage, Flags): title, the project filter shared
// by all of them (`?project=` in the URL, read with projectFilter()), and the page body. 8.2 to 8.6 fill the children.

export function ProjectFilter() {
  const { path, query } = useLocation();
  const projects = useLoad<Project[]>(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  const current = projectFilter(query);
  return (
    <div className="select">
      <select aria-label="Project" value={current ?? ""} onChange={(e) => navigate(withProjectFilter(path, query, e.target.value || null), { replace: true })}>
        <option value="">All Projects</option>
        {current && !projects.data?.some((p) => p.slug === current) && <option value={current}>{current}</option>}
        {projects.data?.map((p) => <option key={p.id} value={p.slug}>{p.name}</option>)}
      </select>
    </div>
  );
}

export function AccountPage({ nav, title, lede, learn, action, children }: { nav: string; title: string; lede: string; learn?: LearnTopic; action?: ReactNode; children: ReactNode }) {
  return (
    <Shell nav={nav} title={title}>
      <div className="page-head">
        <div><h1 className="h1">{title}</h1><p className="lede">{lede}{learn && <> <Learn topic={learn} /></>}</p></div>
        <div className="row gap-2"><ProjectFilter />{action}</div>
      </div>
      {children}
    </Shell>
  );
}

export function ComingSoon({ what }: { what: string }) {
  const { query } = useLocation();
  const slug = projectFilter(query);
  return <div className="empty">No {what}{slug ? <> for <span className="mono">{slug}</span></> : ""} yet.</div>;
}
