import { useState } from "react";
import { PASSWORD_MIN_LENGTH } from "@onenomad/schema/routes/auth";
import { api, problemOf, useLoad, validationProblem, type Problem } from "../api.ts";
import { ago } from "../format.ts";
import { useSession } from "../session.tsx";
import { Shell } from "../shell.tsx";
import { ProblemNote, Skeleton, toast } from "../ui.tsx";

// F2. The signed-in person's own account: the password (the current one is needed; every other session is signed out, this one stays,
// tokens are not touched), the browser sessions that are still valid, and a place for two-factor sign-in (task 7.2).

function PasswordCard({ onChanged }: { onChanged: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const tooShort = next.length > 0 && [...next].length < PASSWORD_MIN_LENGTH;
  const mismatch = again.length > 0 && again !== next;
  const ready = !!current && [...next].length >= PASSWORD_MIN_LENGTH && again === next;

  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const r = await api.accountPasswordChange({ body: { currentPassword: current, newPassword: next } });
      setCurrent(""); setNext(""); setAgain("");
      toast(r.otherSessionsSignedOut > 0 ? `Password changed. ${r.otherSessionsSignedOut} other session${r.otherSessionsSignedOut === 1 ? " was" : "s were"} signed out; this one stays.` : "Password changed. You have no other sessions.");
      onChanged();
    } catch (e) { setProblem(validationProblem(e)); }
    setBusy(false);
  };

  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); if (ready && !busy) void save(); }} aria-labelledby="password-title">
      <div className="card-body stack-4">
        <div><h2 className="settings-title" id="password-title">Password</h2><p className="help">Changing it signs out every other browser session of yours. This one stays, and your tokens keep working.</p></div>
        <div className="field">
          <label className="label" htmlFor="current-password">Current password</label>
          <input className="input" id="current-password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </div>
        <div className="field">
          <label className="label" htmlFor="new-password">New password</label>
          <input className="input" id="new-password" type="password" autoComplete="new-password" aria-invalid={tooShort || undefined} value={next} onChange={(e) => setNext(e.target.value)} />
          {tooShort ? <span className="field-error">At least {PASSWORD_MIN_LENGTH} characters.</span> : <span className="help">At least {PASSWORD_MIN_LENGTH} characters. A few random words joined together works well. No other rules.</span>}
        </div>
        <div className="field">
          <label className="label" htmlFor="again-password">New password again</label>
          <input className="input" id="again-password" type="password" autoComplete="new-password" aria-invalid={mismatch || undefined} value={again} onChange={(e) => setAgain(e.target.value)} />
          {mismatch && <span className="field-error">The two passwords are not the same.</span>}
        </div>
        {problem && <ProblemNote problem={problem} />}
      </div>
      <div className="card-foot"><span /><button className="btn btn-primary" type="submit" disabled={!ready || busy}>{busy ? "Changing…" : "Change Password"}</button></div>
    </form>
  );
}

export function Account() {
  const { user } = useSession();
  const sessions = useLoad((signal) => api.accountSessionsList({ signal }).then((r) => r.items), []);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const others = sessions.data?.filter((s) => !s.current).length ?? 0;

  const signOutOthers = async () => {
    setBusy(true);
    setProblem(undefined);
    try { const r = await api.accountSessionsRevokeOthers(); toast(`${r.signedOut} other session${r.signedOut === 1 ? " is" : "s are"} signed out.`); sessions.reload(); }
    catch (e) { setProblem(problemOf(e)); }
    setBusy(false);
  };

  return (
    <Shell nav="Account" title="Account" narrow>
      <div className="page-head"><div><h1 className="h1">Account</h1><p className="lede">Signed in as <span className="mono">{user.email}</span>{user.isOwner && " (owner)"}.</p></div></div>
      <div className="stack-6">
        <PasswordCard onChanged={sessions.reload} />

        <section className="card" aria-labelledby="sessions-title">
          <div className="card-body stack-4">
            <div><h2 className="settings-title" id="sessions-title">Sessions</h2><p className="help">Browsers signed in as you. A session ends after 30 days, or 7 days without use.</p></div>
            {sessions.error && <ProblemNote problem={sessions.error} />}
            {!sessions.data ? sessions.loading && <Skeleton rows={2} /> : (
              <div className="list">
                {sessions.data.map((s) => (
                  <div className="list-row" key={s.id} style={{ gridTemplateColumns: "minmax(0, 1fr) auto" }}>
                    <div className="two-line"><span className="medium">{s.current ? "This session" : "Another browser"}</span><span className="fg-2 text-sm">Signed in {ago(s.createdAt).toLowerCase()} · last used {ago(s.lastUsedAt).toLowerCase()}</span></div>
                    {s.current && <span className="pill pill-current">Current</span>}
                  </div>
                ))}
              </div>
            )}
            {problem && <ProblemNote problem={problem} />}
          </div>
          <div className="card-foot"><span>{others > 0 ? `${others} other session${others === 1 ? "" : "s"}` : "No other sessions"}</span><button className="btn" type="button" onClick={signOutOthers} disabled={busy || others === 0}>{busy ? "Signing out…" : "Sign Out Other Sessions"}</button></div>
        </section>

        <section className="card" aria-labelledby="two-factor-title">
          <div className="card-body stack-4">
            <div><h2 className="settings-title" id="two-factor-title">Two-factor sign-in</h2><p className="help">{user.twoFactorEnabled ? "Two-factor sign-in is on for this account." : "Not available yet. A later release adds an authenticator app and recovery codes here."}</p></div>
          </div>
        </section>
      </div>
    </Shell>
  );
}
