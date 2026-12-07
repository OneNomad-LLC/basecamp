import { api, useLoad } from "../api.ts";
import { Shell } from "../shell.tsx";
import { Learn, ProblemNote } from "../ui.tsx";
import { FlagsList, FlagsTokens } from "./flags-parts.tsx";

// The project's Flags tab: the same list as the account page, for this project only.
export function ProjectFlags({ projectRef }: { projectRef: string }) {
  const loaded = useLoad(async (signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]);
  const project = loaded.data;
  return (
    <Shell nav="Flags" project={project} title="Flags">
      <div className="page-head"><div><h1 className="h1">Flags</h1><p className="lede">Feature flags for this project, switched per environment without a deploy. <Learn topic="flags" /></p></div></div>
      {loaded.error && <ProblemNote problem={loaded.error} className="mb-4" />}
      {project && <FlagsList key={project.id} projects={[project]} slug={null} />}
      {project && <FlagsTokens project={project} />}
    </Shell>
  );
}
