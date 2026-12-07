import { useState } from "react";
import type { Invite } from "@onenomad/schema/entities/invite";
import type { Member } from "@onenomad/schema/entities/project-member";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { assignableRoles, canManageMember, roleHelp, roleLabel, agoInline } from "../format.ts";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { Avatar, Cmd, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast, type MenuItem } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// F2. A project's members: who is in it and their role, the invites still waiting, and (for the owner and project admins) inviting,
// changing a role and removing. The API decides who may do what and says so in its own words; this screen only hides what the
// person's own role already rules out. No email is sent: the invite link is shown once, to copy and pass on.

function InviteDialog({ projectId, projectName, isOwner, onClose, onCreated }: { projectId: string; projectName: string; isOwner: boolean; onClose: () => void; onCreated: () => void }) {
  const roles = assignableRoles(isOwner);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("developer");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [made, setMade] = useState<{ email: string; link: string }>();
  const create = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const r = await api.invitesCreate({ body: { email: email.trim(), projects: [{ project: projectId, role: role as "admin" | "developer" | "viewer" }] } });
      setMade({ email: r.email, link: r.link });
      onCreated();
    } catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };
  if (made) {
    return (
      <Dialog title="Send the Invite Link" wide onClose={onClose} onSubmit={onClose}
        lede={<>Nothing is emailed. Copy this link and send it to <b>{made.email}</b> yourself. It works once, for 7 days, and is shown only now.</>}
        foot={<><span /><button className="btn btn-primary" type="submit">Done</button></>}>
        <Cmd text={made.link} multi />
      </Dialog>
    );
  }
  return (
    <Dialog title="Invite Someone" onClose={onClose} onSubmit={() => { if (!busy && email.trim()) void create(); }}
      lede={<>To <b>{projectName}</b>. They set a password from the link and see only the projects they are invited to.</>}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !email.trim()}>{busy ? "Inviting…" : "Create Invite"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="invite-email">Email</label>
        <input className="input" id="invite-email" type="email" autoComplete="off" spellCheck={false} placeholder="name@example.com" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} />
      </div>
      <div className="field">
        <label className="label" htmlFor="invite-role">Role</label>
        <div className="select select-block">
          <select id="invite-role" value={role} onChange={(e) => setRole(e.target.value)}>
            {roles.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </select>
        </div>
        <span className="help">{roleHelp[role]}</span>
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function MemberRow({ m, isSelf, menu }: { m: Member; isSelf: boolean; menu: MenuItem[] }) {
  return (
    <div className="list-row token-row">
      <div className="actor">
        <Avatar id={m.user.id} />
        <div className="two-line"><span className="truncate medium">{m.user.email}{isSelf && <span className="fg-3"> (you)</span>}</span><span className="fg-2 truncate text-sm">Joined {agoInline(m.createdAt)}</span></div>
      </div>
      <div data-c="scopes" className="pills"><span className="pill" title={roleHelp[m.role]}>{roleLabel(m.role)}</span></div>
      <div data-c="used" className="fg-2 nowrap" />
      <div><Menu label={`Actions for ${m.user.email}`} items={menu} /></div>
    </div>
  );
}

export function ProjectMembers({ projectRef }: { projectRef: string }) {
  const { user } = useSession();
  const project = useLoad((signal) => api.projectsGet({ params: { project: projectRef }, signal }), [projectRef]);
  const members = useLoad((signal) => api.membersList({ params: { project: projectRef }, signal }).then((r) => r.items), [projectRef]);
  // Only an owner or an admin may see invites; anyone else's refusal is simply an empty list.
  const invites = useLoad(async (signal) => {
    try { return (await api.invitesList({ signal })).items; } catch { return [] as Invite[]; }
  }, [projectRef]);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [problem, setProblem] = useState<Problem>();

  const p = project.data;
  const myRole = members.data?.find((m) => m.user.id === user.id)?.role ?? null;
  const me = { isOwner: user.isOwner, role: myRole };
  const canInvite = user.isOwner || myRole === "admin";
  const waiting = (invites.data ?? []).filter((i) => i.projects.some((x) => x.project.id === p?.id));

  const setRole = async (m: Member, role: string) => {
    if (!p) return;
    setProblem(undefined);
    try {
      await api.membersSet({ params: { project: p.id, user: m.user.id }, body: { role: role as "admin" | "developer" | "viewer" } });
      toast(`${m.user.email} is now ${role}. It applies from their next request.`);
      members.reload();
    } catch (e) { setProblem(problemOf(e)); }
  };
  const revoke = async (i: Invite) => {
    setProblem(undefined);
    try { await api.invitesRevoke({ params: { invite: i.id } }); toast(`The invite for ${i.email} is revoked. Its link no longer works.`); invites.reload(); }
    catch (e) { setProblem(problemOf(e)); }
  };
  const menuFor = (m: Member): MenuItem[] => {
    if (!canManageMember(me, m)) return [];
    return [
      ...assignableRoles(user.isOwner).filter((r) => r !== m.role).map((r) => ({ label: `Make ${roleLabel(r)}`, icon: "users", onSelect: () => void setRole(m, r) })),
      { label: "Remove from Project", icon: "trash-2", danger: true, onSelect: () => setRemoving(m) },
    ];
  };

  return (
    <Shell nav="Members" project={p} title="Members" narrow>
      {inviting && p && <InviteDialog projectId={p.id} projectName={p.name} isOwner={user.isOwner} onClose={() => setInviting(false)} onCreated={invites.reload} />}
      {removing && p && (
        <PlanDialog title="Remove Member" danger confirmName={removing.user.email} submitLabel="Remove Member" busyLabel="Removing…" onClose={() => setRemoving(null)}
          lede={<><b>{removing.user.email}</b> loses {p.name} from their next request. Their other projects and sessions stay.</>}
          plan={(signal) => api.membersRemove({ params: { project: p.id, user: removing.user.id }, dryRun: true, signal })}
          run={async () => { await api.membersRemove({ params: { project: p.id, user: removing.user.id } }); toast(`${removing.user.email} is removed from ${p.name}.`); setRemoving(null); members.reload(); }} />
      )}
      <div className="page-head">
        <div><h1 className="h1">Members</h1><p className="lede">Who can see {p ? <b>{p.name}</b> : "this project"}, and what they may do. The owner can reach every project. <Learn topic="members" /></p></div>
        {canInvite && <button className="btn btn-primary" type="button" onClick={() => setInviting(true)} disabled={!p}><Icon name="plus" />Invite</button>}
      </div>
      {(project.error ?? members.error ?? problem) && <ProblemNote problem={(project.error ?? members.error ?? problem)!} className="mb-4" />}
      {!members.data ? members.loading && <Skeleton rows={3} /> : members.data.length === 0 ? (
        <div className="empty">Nobody but the owner can see this project yet.{canInvite && " Invite someone to give them a role on it."}</div>
      ) : (
        <div className="list">
          <div className="list-row token-row list-head"><div>Person</div><div data-c="scopes">Role</div><div data-c="used" /><div /></div>
          {members.data.map((m) => <MemberRow key={m.user.id} m={m} isSelf={m.user.id === user.id} menu={menuFor(m)} />)}
        </div>
      )}
      {canInvite && waiting.length > 0 && (
        <section className="mt-6" aria-label="Invites waiting">
          <h2 className="settings-title mb-4">Invites waiting</h2>
          <div className="list">
            {waiting.map((i) => (
              <div className="list-row token-row" key={i.id}>
                <div className="actor"><span className="agent" aria-hidden="true"><Icon name="plus" className="icon-xs" /></span><div className="two-line"><span className="truncate medium">{i.email}</span><span className="fg-2 truncate text-sm">Expires {new Date(i.expiresAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}{i.createdBy && ` · by ${i.createdBy.email}`}</span></div></div>
                <div data-c="scopes" className="pills">{i.projects.filter((x) => x.project.id === p?.id).map((x) => <span key={x.project.id} className="pill">{roleLabel(x.role)}</span>)}</div>
                <div data-c="used" className="fg-2 nowrap" />
                <div><Menu label={`Actions for the invite to ${i.email}`} items={[{ label: "Revoke Invite", icon: "trash-2", danger: true, onSelect: () => void revoke(i) }]} /></div>
              </div>
            ))}
          </div>
        </section>
      )}
    </Shell>
  );
}
