import { api, useLoad } from "../api.ts";
import { Shell } from "../shell.tsx";

// Placeholder for the project's Flags tab: 8.6 replaces the body of this component.
export function ProjectFlags({ projectRef }: { projectRef: string }) {
  const project = useLoad(async (signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]).data;
  return (
    <Shell nav="Flags" project={project} title="Flags">
      <div className="page-head"><div><h1 className="h1">Flags</h1><p className="lede">Feature flags for this project, switched per environment without a deploy.</p></div></div>
      <div className="empty">No flags yet.</div>
    </Shell>
  );
}
