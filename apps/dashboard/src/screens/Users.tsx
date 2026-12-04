import { useState } from "react";
import type { UserListItem } from "@onenomad/schema/entities/user";
import { api, useLoad } from "../api.ts";
import { roleLabel } from "../format.ts";
import { Avatar, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// F2, owner only (Settings). Everyone with a login and the projects they belong to. Removing a user ends their sessions and tokens
// at once and removes their memberships; the owner cannot be removed. Inviting is done per project, on its Members screen.

export function UsersCard() {
  const users = useLoad((signal) => api.usersList({ signal }).then((r) => r.items), []);
  const [removing, setRemoving] = useState<UserListItem | null>(null);
  const [resetting, setResetting] = useState<UserListItem | null>(null);

  return (
    <section className="card" aria-labelledby="users-title">
      {removing && (
        <PlanDialog title="Remove User" danger confirmName={removing.email} submitLabel="Remove User" busyLabel="Removingâ€¦" onClose={() => setRemoving(null)}
          lede={<><b>{removing.email}</b> is signed out everywhere, their tokens stop working and they leave every project. Their past actions stay in the activity log.</>}
          plan={(signal) => api.usersRemove({ params: { user: removing.id }, dryRun: true, signal })}
          run={async () => { await api.usersRemove({ params: { user: removing.id } }); toast(`${removing.email} is removed.`); setRemoving(null); users.reload(); }} />
      )}
      {resetting && (
        <PlanDialog title="Reset Two-Factor" submitLabel="Reset Two-Factor" busyLabel="Resetting…" onClose={() => setResetting(null)}
          lede={<><b>{resetting.email}</b> signs in with the password alone again, and is signed out of every browser. Their tokens keep working. They can turn two-factor on again from their Account screen.</>}
          plan={(signal) => api.usersTwoFactorReset({ params: { user: resetting.id }, dryRun: true, signal })}
          run={async () => { await api.usersTwoFactorReset({ params: { user: resetting.id } }); toast(`Two-factor sign-in is off for ${resetting.email}.`); setResetting(null); users.reload(); }} />
      )}
      <div className="card-body stack-4">
        <div><h2 className="settings-title" id="users-title">Users</h2><p className="help">Everyone with a login on this server. Invite people from a project's Members page.</p></div>
        {users.error && <ProblemNote problem={users.error} />}
        {!users.data ? users.loading && <Skeleton rows={2} /> : (
          <div className="list">
            {users.data.map((u) => (
              <div className="list-row token-row" key={u.id}>
                <div className="actor"><Avatar id={u.id} /><div className="two-line"><span className="truncate medium">{u.email}</span><span className="fg-2 truncate text-sm">{u.isOwner ? "Owner: every project" : u.projects.length === 0 ? "No projects" : `${u.projects.length} project${u.projects.length === 1 ? "" : "s"}`}{u.twoFactorEnabled && " · two-factor on"}</span></div></div>
                <div data-c="scopes" className="pills">{u.projects.map((p) => <span key={p.project.id} className="pill">{p.project.name} Â· {roleLabel(p.role)}</span>)}</div>
                <div data-c="used" className="fg-2 nowrap" />
                <div><Menu label={`Actions for ${u.email}`} items={[
                  ...(u.twoFactorEnabled && !u.isOwner ? [{ label: "Reset Two-Factor", icon: "lock", onSelect: () => setResetting(u) }] : []),
                  ...(u.isOwner ? [] : [{ label: "Remove User", icon: "trash-2", danger: true, onSelect: () => setRemoving(u) }]),
                ]} /></div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
