import { and, eq } from "drizzle-orm";
import { ApiException, apiError } from "@onenomad/schema/errors";
import type { Principal } from "../auth/authorize.ts";
import { projectMember } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";

// What reads the organisation's GitHub repositories is for "admins and owners". The routes are about the whole organisation, not one project, so the
// shell has already checked the route table's role; who is an admin is a project role, so it is asked here.
export async function assertOwnerOrAdmin(deps: Pick<Deps, "db">, p: Principal): Promise<void> {
  const refused = () => new ApiException(apiError("forbidden", { reason: "role_too_low", needs: "admin" }));
  // A token limited to some projects cannot read what is organisation-wide: the owner's token too.
  if (p.kind === "token" && p.projectIds !== null) throw refused();
  if (p.isOwner) return;
  const [admin] = await deps.db.select({ projectId: projectMember.projectId }).from(projectMember)
    .where(and(eq(projectMember.organisationId, p.organisationId), eq(projectMember.userId, p.userId), eq(projectMember.role, "admin"))).limit(1);
  if (!admin) throw refused();
}
