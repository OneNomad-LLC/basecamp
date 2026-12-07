import { useEffect, useState } from "react";
import { brand } from "@onenomad/schema/brand";
import { defaultTokenScopes, elevatedTokenScopes, type TokenCreated, type TokenListItem, type TokenScope } from "@onenomad/schema/entities/token";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago, scopeLabel, agoInline } from "../format.ts";
import { navigate, useLocation } from "../router.tsx";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { accountTabs } from "./Account.tsx";
import { Cmd, Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";

// S15. A token lets an agent or a script act as you. Creating, listing and revoking tokens needs a signed-in person; the
// owner can also list everyone's (`everyone`). The secret is in the create answer once and never again.

const scopeHelp: Record<string, string> = {
  deploy: "Create projects and apps, deploy, and change an app's settings.",
  "logs:read": "Read build output and runtime logs.",
  rollback: "Switch traffic back to an earlier version.",
  delete: "Remove projects and apps. This cannot be undone.",
  domains: "Add, remove or repoint the addresses your apps answer on.",
  "secrets:read": "See secret environment variables and database passwords.",
  "tokens:manage": "Create, list and revoke access tokens, never with more access than this one has.",
  "audit:read": "Read the audit log: who changed what, and when.",
  "members:manage": "Invite people, change roles and remove members, within what this person may manage.",
  "flags:read": "See feature flags and what they serve for a context.",
  "flags:write": "Create flags and change their settings. Apps see the change within seconds.",
};
const elevated = new Set<string>(elevatedTokenScopes);
const DAY = 86_400_000;

function CreateTokenDialog({ projects, onClose, onCreated }: { projects: { id: string; name: string }[]; onClose: () => void; onCreated: (t: TokenCreated) => void }) {
  const [name, setName] = useState("");
  const [allProjects, setAllProjects] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [scopes, setScopes] = useState<Set<TokenScope>>(new Set(defaultTokenScopes));
  const [expiry, setExpiry] = useState("never");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const toggle = <T,>(set: Set<T>, v: T) => { const n = new Set(set); if (n.has(v)) n.delete(v); else n.add(v); return n; };

  const create = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const t = await api.tokensCreate({ body: {
        name: name.trim(),
        scopes: [...scopes],
        projectIds: allProjects ? null : [...picked] as `prj_${string}`[],
        expiresAt: expiry === "never" ? null : new Date(Date.now() + Number(expiry) * DAY).toISOString(),
      } });
      onCreated(t);
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  const invalid = !name.trim() || scopes.size === 0 || (!allProjects && picked.size === 0);

  return (
    <Dialog title="Create Token" lede="Everything this token does is recorded under its name." onClose={onClose} onSubmit={create}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || invalid}>Create Token</button></>}>
      <div className="field">
        <label className="label" htmlFor="token-name">Name</label>
        <input className="input mono" id="token-name" autoComplete="off" placeholder="claude-code-laptop" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
      </div>

      <fieldset className="fieldset">
        <legend>Projects</legend>
        <label className="choice"><input className="radio" type="radio" name="projects" checked={allProjects} onChange={() => setAllProjects(true)} /><span className="choice-text"><span className="choice-title">All projects</span><span className="help">Including projects created later.</span></span></label>
        <label className="choice"><input className="radio" type="radio" name="projects" checked={!allProjects} onChange={() => setAllProjects(false)} disabled={projects.length === 0} /><span className="choice-text"><span className="choice-title">Only selected projects</span>{projects.length === 0 && <span className="help">There are no projects yet.</span>}</span></label>
        {!allProjects && (
          <div className="indent">
            {projects.map((p) => (
              <label className="choice" key={p.id}><input className="check" type="checkbox" checked={picked.has(p.id)} onChange={() => setPicked(toggle(picked, p.id))} /><span className="choice-text">{p.name}</span></label>
            ))}
          </div>
        )}
      </fieldset>

      <fieldset className="fieldset">
        <legend>Scopes</legend>
        {defaultTokenScopes.map((s) => (
          <label className="choice" key={s}><input className="check" type="checkbox" checked={scopes.has(s)} onChange={() => setScopes(toggle(scopes, s))} /><span className="choice-text"><span className="choice-title">{scopeLabel(s)}</span><span className="help">{scopeHelp[s]}</span></span></label>
        ))}
        <div className="well">
          <div className="well-note"><Icon name="triangle-alert" className="icon-sm" />These can remove data or expose secrets. Turn one on only when the task needs it.</div>
          {elevatedTokenScopes.map((s) => (
            <label className="choice-row" key={s}><span className="choice-text"><span className="choice-title">{scopeLabel(s)}</span><span className="help">{scopeHelp[s]}</span></span><input className="switch" type="checkbox" role="switch" checked={scopes.has(s)} onChange={() => setScopes(toggle(scopes, s))} /></label>
          ))}
        </div>
      </fieldset>

      <div className="field">
        <label className="label" htmlFor="token-expiry">Expires</label>
        <div className="select select-block">
          <select id="token-expiry" value={expiry} onChange={(e) => setExpiry(e.target.value)}>
            <option value="never">Never</option><option value="7">In 7 days</option><option value="30">In 30 days</option><option value="90">In 90 days</option>
          </select>
        </div>
      </div>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

function TokenRow({ t, projectName, showOwner, onRevoke }: { t: TokenListItem; projectName: (id: string) => string; showOwner: boolean; onRevoke: (t: TokenListItem) => void }) {
  const where = t.projectIds === null ? "All projects" : t.projectIds.map(projectName).join(", ");
  const expired = t.expiresAt !== null && Date.parse(t.expiresAt) < Date.now();
  const meta = [
    `Created ${agoInline(t.createdAt)}`,
    showOwner ? `by ${t.owner.email}` : null,
    where,
    t.createdFrom === "server" ? "made on the server" : t.createdFrom !== "api" ? t.createdFrom : null,
  ].filter(Boolean).join(" · ");
  const ended = t.revokedAt ? `Revoked ${agoInline(t.revokedAt)}` : expired ? "Expired" : null;
  return (
    <div className="list-row token-row" data-ended={ended ? "" : undefined}>
      <div className="actor">
        <span className="agent" aria-hidden="true"><Icon name="sparkle" className="icon-xs" /></span>
        <div className="two-line"><span className="mono truncate medium">{t.name}</span><span className="fg-2 truncate text-sm">{meta}</span></div>
      </div>
      <div data-c="scopes" className="pills">
        {ended && <span className="pill">{ended}</span>}
        {t.scopes.map((s) => <span key={s} className={`pill${elevated.has(s) ? " pill-warn" : ""}`}>{scopeLabel(s)}</span>)}
        {t.expiresAt && !ended && <span className="pill">Expires {new Date(t.expiresAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</span>}
      </div>
      <div data-c="used" className="fg-2 nowrap">{t.lastUsedAt ? ago(t.lastUsedAt) : "Never"}</div>
      <div><Menu label={`Actions for ${t.name}`} items={t.revokedAt ? [] : [{ label: "Revoke", icon: "trash-2", danger: true, onSelect: () => onRevoke(t) }]} /></div>
    </div>
  );
}

export function Tokens() {
  const { user } = useSession();
  const { query } = useLocation();
  const [everyone, setEveryone] = useState(false);
  const [items, setItems] = useState<TokenListItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const [created, setCreated] = useState<TokenCreated | null>(null);
  const [revoking, setRevoking] = useState<TokenListItem | null>(null);
  const [tick, setTick] = useState(0);
  const creating = query.get("new") === "1";
  const projects = useLoad((signal) => api.projectsList({ query: { limit: 100 }, signal }).then((r) => r.items), []);
  const projectName = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? "a deleted project";

  const page = (after: string | null, signal?: AbortSignal) =>
    api.tokensList({ query: { limit: 50, cursor: after ?? undefined, everyone: everyone || undefined }, signal }).then((r) => { setCursor(r.nextCursor); return r.items; });
  useEffect(() => {
    const ac = new AbortController();
    page(null, ac.signal).then(setItems, (e: unknown) => { if (!ac.signal.aborted) setProblem(problemOf(e)); });
    return () => ac.abort();
  }, [everyone, tick]);

  const revoke = async () => {
    if (!revoking) return;
    try { await api.tokensRevoke({ params: { token: revoking.id } }); if (created?.id === revoking.id) setCreated(null); toast(`${revoking.name} is revoked. Anything using it stops working now.`); setTick((n) => n + 1); }
    catch (e) { setProblem(problemOf(e)); }
    setRevoking(null);
  };
  const close = () => navigate("/account/tokens", { replace: true });

  return (
    <Shell nav="Account" title="Access Tokens" subtabs={accountTabs} narrow>
      {creating && <CreateTokenDialog projects={projects.data ?? []} onClose={close} onCreated={(t) => { setCreated(t); close(); setTick((n) => n + 1); }} />}
      {revoking && (
        <Dialog title="Revoke Token" lede={<>Anything using <span className="mono">{revoking.name}</span> stops working at once. This cannot be undone.</>} onClose={() => setRevoking(null)} onSubmit={revoke}
          foot={<><button className="btn" type="button" onClick={() => setRevoking(null)}>Cancel</button><button className="btn btn-danger" type="submit">Revoke Token</button></>}>
          <p className="fg-2">Its actions stay in the record under its name.</p>
        </Dialog>
      )}
      <div className="page-head">
        <div>
          <h1 className="h1">Access Tokens</h1>
          <p className="lede">An access token lets something other than this browser use {brand.productName} as you, without your password: an AI agent over MCP, the <span className="mono">{brand.cliCommand}</span> command on a CI server, or your own scripts. Each token is limited to the scopes and projects you choose, and you can revoke it at any time.</p>
          <p className="fg-2">Signing in with <span className="mono">{brand.cliCommand} login</span> on your own computer does not need one. <Learn topic="tokens" /></p>
        </div>
        <button className="btn btn-primary" type="button" onClick={() => navigate("/account/tokens?new=1")}>Create Token</button>
      </div>

      {created && (
        <section className="reveal" aria-labelledby="reveal-title">
          <h2 className="reveal-title" id="reveal-title"><Icon name="circle-check" />Token created</h2>
          <p>Copy <span className="mono">{created.name}</span> now. It is shown once, and only its fingerprint is stored.</p>
          <Cmd text={created.secret} />
          <p>Give it to your agent as <span className="mono">CAMP_TOKEN</span> with <span className="mono">CAMP_SERVER={location.origin}</span>, or run <span className="mono">{brand.cliCommand} login {location.origin} --token-stdin</span> and paste it.</p>
        </section>
      )}

      {user.isOwner && (
        <div className="toolbar">
          <div className="seg seg-text" role="group" aria-label="Whose tokens">
            <button type="button" aria-pressed={!everyone} onClick={() => setEveryone(false)}>Mine</button>
            <button type="button" aria-pressed={everyone} onClick={() => setEveryone(true)}>Everyone</button>
          </div>
        </div>
      )}
      {problem && <ProblemNote problem={problem} className="mb-4" />}
      {!items ? <Skeleton rows={4} /> : items.length === 0 ? (
        <div className="empty">No access tokens yet. Create one for each agent, CI pipeline or script, so each one's actions are recorded under its own name.</div>
      ) : (
        <>
          <div className="list">
            <div className="list-row token-row list-head"><div>Token</div><div data-c="scopes">Scopes</div><div data-c="used">Last active</div><div /></div>
            {items.map((t) => <TokenRow key={t.id} t={t} projectName={projectName} showOwner={everyone} onRevoke={setRevoking} />)}
          </div>
          {cursor && <button className="btn load-more" type="button" onClick={() => page(cursor).then((more) => setItems((cur) => [...(cur ?? []), ...more]), (e: unknown) => setProblem(problemOf(e)))}>Load More</button>}
        </>
      )}
    </Shell>
  );
}
