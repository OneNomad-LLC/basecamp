import { useEffect, useState, type FormEvent } from "react";
import { brand } from "@nomad-deploy/schema/brand";
import { api, problemOf, type Problem } from "../api.ts";
import { safeNext } from "../format.ts";
import { navigate, useLocation } from "../router.tsx";
import { ProblemNote } from "../ui.tsx";

// S2. Email and password only in phase 1 (two-factor is phase 7). authSignIn sets the session cookie on this origin.
// `next` brings a person back to where they were sent from, including the plain CLI approval page.

const plainPages = ["/cli-login", "/setup"];

export function SignIn() {
  const { query } = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  useEffect(() => { document.title = `Sign in · ${brand.productName}`; }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setProblem(undefined);
    try {
      await api.authSignIn({ body: { email: email.trim(), password } });
      const next = safeNext(query.get("next"), location.origin) ?? "/";
      if (plainPages.some((p) => next === p || next.startsWith(`${p}?`))) location.assign(next);
      else navigate(next, { replace: true });
    } catch (err) {
      setProblem(problemOf(err));
      setBusy(false);
    }
  };

  return (
    <main className="signin">
      <form className="signin-card" onSubmit={submit} aria-labelledby="signin-title">
        <div className="signin-brand"><span className="ws-mark" aria-hidden="true" /><span>{brand.productName}</span></div>
        <h1 className="h1" id="signin-title">Sign in</h1>
        <p className="lede">to <span className="mono">{location.host}</span></p>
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
        <p className="note">From a terminal: <span className="mono">{brand.cliCommand} login {location.origin}</span></p>
      </form>
    </main>
  );
}
