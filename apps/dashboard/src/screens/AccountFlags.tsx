import { api, useLoad } from "../api.ts";
import { projectFilter } from "../project-filter.ts";
import { useLocation } from "../router.tsx";
import { ProblemNote, Skeleton } from "../ui.tsx";
import { AccountPage } from "./AccountPage.tsx";
import { FlagsList } from "./flags-parts.tsx";

// The account's Flags page: every project's flags in one list, with the shared project filter and search. A flag's own page is /projects/:project/flags/:flag.
export function AccountFlags() {
  const { query } = useLocation();
  const projects = useLoad(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  return (
    <AccountPage nav="Flags" title="Flags" lede="Feature flags, switched per environment without a deploy." learn="flags">
      {projects.error && <ProblemNote problem={projects.error} className="mb-4" />}
      {!projects.data ? <Skeleton rows={3} /> : <FlagsList projects={projects.data} slug={projectFilter(query)} />}
    </AccountPage>
  );
}
