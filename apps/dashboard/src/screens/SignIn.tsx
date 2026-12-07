import { useEffect, useState, type FormEvent } from "react";
import { brand } from "@onenomad/schema/brand";
import { isNomadApiError } from "@onenomad/sdk/errors";
import { api, problemOf, type Problem } from "../api.ts";
import { safeNext } from "../format.ts";
import { navigate, useLocation } from "../router.tsx";
import { CampfireMark, ProblemNote } from "../ui.tsx";

// S2. Email and password, then (when the account has two-factor on) a code from the authenticator app or a recovery code.
// authSignIn answers two_factor_required with a challenge; authSignInTwoFactor takes the challenge and the code and sets the session cookie on this origin.
// `next` brings a person back to where they were sent from, including the plain CLI approval page.

const plainPages = ["/cli-login", "/setup", "/protection/hop"]; // served by the server, not the dashboard: a full page load

export function SignIn() {
  const { query } = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<string>();
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  useEffect(() => { document.title = `Sign in · ${brand.productName}`; }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      if (challenge) await api.authSignInTwoFactor({ body: { challenge, code: code.trim() } });
      else await api.authSignIn({ body: { email: email.trim(), password } });
      const next = safeNext(query.get("next"), location.origin) ?? "/";
      if (plainPages.some((p) => next === p || next.startsWith(`${p}?`))) location.assign(next);
      else navigate(next, { replace: true });
    } catch (err) {
      const needsCode = isNomadApiError(err) ? err.detailFor("two_factor_required") : undefined;
      if (needsCode?.challenge) { setChallenge(needsCode.challenge); setPassword(""); } // the password step is done: ask for the code
      else if (challenge && isNomadApiError(err) && err.code === "two_factor_required") { setChallenge(undefined); setCode(""); setProblem(problemOf(err)); } // the challenge ran out: back to the password
      else setProblem(problemOf(err));
      setBusy(false);
    }
  };

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit} aria-labelledby="signin-title">
        <div className="signin-brand"><CampfireMark /><span>{brand.productName}</span></div>
        <h1 className="h1" id="signin-title">Sign in</h1>
        <p className="lede">to <span className="mono">{location.host}</span></p>
        {challenge ? (
          <div className="stack-4 mt-6">
            <div className="field">
              <label className="label" htmlFor="code">{recovery ? "Recovery code" : "Authentication code"}</label>
              <input className="input mono" id="code" inputMode={recovery ? "text" : "numeric"} autoComplete="one-time-code" required autoFocus spellCheck={false} value={code}
                placeholder={recovery ? "xxxxx-xxxxx" : "123456"} onChange={(e) => setCode(e.target.value)} />
              <span className="help">{recovery ? "One of the recovery codes you saved. Each works once." : "The 6-digit code from your authenticator app."}</span>
            </div>
            {problem && <ProblemNote problem={problem} />}
            <button className="btn btn-primary btn-lg signin-submit" type="submit" disabled={busy}>{busy ? "Checking…" : "Sign In"}</button>
            <button className="btn btn-ghost" type="button" onClick={() => { setRecovery(!recovery); setCode(""); setProblem(undefined); }}>{recovery ? "Use the code from my app" : "Use a recovery code"}</button>
          </div>
        ) : (
          <div className="stack-4 mt-6">
            <div className="field">
              <label className="label" htmlFor="email">Email</label>
              <input className="input" id="email" type="email" autoComplete="username" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="field">
              <label className="label" htmlFor="password">Password</label>
              <input className="input" id="password" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            {problem && <ProblemNote problem={problem} />}
            <button className="btn btn-primary btn-lg signin-submit" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign In"}</button>
          </div>
        )}
        <p className="note">From a terminal: <span className="mono">{brand.cliCommand} login {location.origin}</span></p>
      </form>
    </main>
  );
}
