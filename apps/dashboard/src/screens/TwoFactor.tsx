import { useState, type FormEvent, type ReactNode } from "react";
import { api, problemOf, useLoad, validationProblem, type Problem } from "../api.ts";
import { qrSvg } from "../qr.ts";
import { Cmd, ProblemNote, toast } from "../ui.tsx";

// F2 (Q-7). Two-factor sign-in on the Account screen: set up with an authenticator app (a QR code drawn here, in the browser, from the
// otpauth address the server makes; the secret is also shown as text), recovery codes shown once, and turning it off or making new
// recovery codes with a current code. The secret and the codes live only in this component's state while they are on screen.

type Mode = { kind: "idle" } | { kind: "setup"; secret: string; uri: string } | { kind: "codes"; codes: string[] } | { kind: "disable" } | { kind: "regenerate" };

function Qr({ text }: { text: string }) {
  const svg = qrSvg(text);
  if (!svg) return null;
  return (
    <svg role="img" aria-label="QR code for your authenticator app" viewBox={`0 0 ${svg.size} ${svg.size}`} width={192} height={192} shapeRendering="crispEdges"
      style={{ background: "#fff", borderRadius: 8, flex: "none" }}>
      <path d={svg.path} fill="#000" />
    </svg>
  );
}

function CodeField({ id, label, value, onChange, help }: { id: string; label: string; value: string; onChange: (v: string) => void; help?: ReactNode }) {
  return (
    <div className="field">
      <label className="label" htmlFor={id}>{label}</label>
      <input className="input mono" id={id} autoComplete="one-time-code" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} />
      {help && <span className="help">{help}</span>}
    </div>
  );
}

const rowStyle = { display: "flex", gap: "var(--space-2)" } as const;

export function TwoFactorCard() {
  const me = useLoad((signal) => api.authMe({ signal }), []);
  const [mode, setMode] = useState<Mode>({ kind: "idle" });
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const on = me.data?.user.twoFactorEnabled ?? false;

  const go = (kind: "idle" | "disable" | "regenerate") => { setMode({ kind }); setCode(""); setPassword(""); setProblem(undefined); };
  const run = async (work: () => Promise<void>, fail: (e: unknown) => Problem = problemOf) => {
    setBusy(true);
    setProblem(undefined);
    try { await work(); } catch (e) { setProblem(fail(e)); }
    setBusy(false);
  };

  const start = () => run(async () => { const r = await api.accountTwoFactorStart(); setMode({ kind: "setup", secret: r.secret, uri: r.uri }); setCode(""); });
  const confirm = (e: FormEvent) => { e.preventDefault(); void run(async () => { const r = await api.accountTwoFactorConfirm({ body: { code: code.trim() } }); setMode({ kind: "codes", codes: r.recoveryCodes }); me.reload(); }); };
  const disable = (e: FormEvent) => { e.preventDefault(); void run(async () => { await api.accountTwoFactorDisable({ body: { password, code: code.trim() } }); toast("Two-factor sign-in is off."); go("idle"); me.reload(); }, validationProblem); };
  const regenerate = (e: FormEvent) => { e.preventDefault(); void run(async () => { const r = await api.accountTwoFactorRecoveryCodes({ body: { code: code.trim() } }); setMode({ kind: "codes", codes: r.recoveryCodes }); }); };

  return (
    <section className="card" aria-labelledby="two-factor-title">
      <div className="card-body stack-4">
        <div>
          <h2 className="settings-title" id="two-factor-title">Two-factor sign-in</h2>
          <p className="help">{on ? "On. Signing in asks for a code from your authenticator app after the password. Tokens are not affected." : "Off. Add an authenticator app (such as 1Password, Authy or Google Authenticator) so a stolen password is not enough to sign in."}</p>
        </div>
        {me.error && <ProblemNote problem={me.error} />}

        {mode.kind === "setup" && (
          <form className="stack-4" onSubmit={confirm}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-4)", alignItems: "flex-start" }}>
              <Qr text={mode.uri} />
              <div className="stack-4" style={{ flex: "1 1 240px", minWidth: 0 }}>
                <p className="help">1. Scan the code with your authenticator app, or add the secret by hand.</p>
                <Cmd text={mode.secret} />
                <p className="help"><a className="ulink" href={mode.uri}>Open in an authenticator app on this device</a></p>
              </div>
            </div>
            <CodeField id="tf-confirm" label="2. Enter the 6-digit code it shows" value={code} onChange={setCode} />
            {problem && <ProblemNote problem={problem} />}
            <div style={rowStyle}>
              <button className="btn btn-primary" type="submit" disabled={busy || code.trim().length !== 6}>{busy ? "Checking…" : "Turn On"}</button>
              <button className="btn" type="button" onClick={() => go("idle")} disabled={busy}>Cancel</button>
            </div>
          </form>
        )}

        {mode.kind === "codes" && (
          <div className="stack-4">
            <div className="well-note well-note-solo">Save these recovery codes now. Each works once in place of an app code, and they are not shown again.</div>
            <Cmd text={mode.codes.join("\n")} multi />
            <div><button className="btn btn-primary" type="button" onClick={() => go("idle")}>I Have Saved Them</button></div>
          </div>
        )}

        {mode.kind === "disable" && (
          <form className="stack-4" onSubmit={disable}>
            <div className="field">
              <label className="label" htmlFor="tf-password">Password</label>
              <input className="input" id="tf-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            <CodeField id="tf-disable" label="Code from your app, or a recovery code" value={code} onChange={setCode} />
            {problem && <ProblemNote problem={problem} />}
            <div style={rowStyle}>
              <button className="btn btn-danger-solid" type="submit" disabled={busy || !password || !code.trim()}>{busy ? "Turning off…" : "Turn Off"}</button>
              <button className="btn" type="button" onClick={() => go("idle")} disabled={busy}>Cancel</button>
            </div>
          </form>
        )}

        {mode.kind === "regenerate" && (
          <form className="stack-4" onSubmit={regenerate}>
            <CodeField id="tf-regen" label="Code from your app, or a recovery code" value={code} onChange={setCode} help="The old recovery codes stop working." />
            {problem && <ProblemNote problem={problem} />}
            <div style={rowStyle}>
              <button className="btn btn-primary" type="submit" disabled={busy || !code.trim()}>{busy ? "Making…" : "Make New Codes"}</button>
              <button className="btn" type="button" onClick={() => go("idle")} disabled={busy}>Cancel</button>
            </div>
          </form>
        )}

        {mode.kind === "idle" && problem && <ProblemNote problem={problem} />}
      </div>
      {mode.kind === "idle" && me.data && (
        <div className="card-foot">
          <span />
          <span style={rowStyle}>
            {on ? <>
              <button className="btn" type="button" onClick={() => go("regenerate")}>New Recovery Codes</button>
              <button className="btn" type="button" onClick={() => go("disable")}>Turn Off</button>
            </> : <button className="btn btn-primary" type="button" onClick={start} disabled={busy}>{busy ? "Starting…" : "Set Up"}</button>}
          </span>
        </div>
      )}
    </section>
  );
}
