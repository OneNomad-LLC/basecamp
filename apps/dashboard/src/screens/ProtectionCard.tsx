import { useEffect, useState } from "react";
import { protectionLimits, type Protection, type UpdateProtectionInput } from "@onenomad/schema/entities/protection";
import { api, useLoad } from "../api.ts";
import { Icon, Learn, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// Deployment protection (task 10.2, Q-27) in a project's Settings: what is protected (nothing, previews, or previews and production) and how a visitor gets in (a member
// of the project signs in to Basecamp, or one shared password). protectionGet reads it; protectionSet saves it after its dry run (the same plan the CLI and MCP show).
// The password is write-only: it is never shown again, only whether one is saved.

const modes = [["off", "Nothing"], ["previews", "Preview deployments"], ["all", "Preview and production deployments"]] as const;
const methods = [["signin", "Basecamp sign-in: members of this project"], ["password", "A shared password"]] as const;

export function ProtectionCard({ project }: { project: string }) {
  const loaded = useLoad((signal) => api.protectionGet({ params: { project }, signal }), [project]);
  const [saved, setSaved] = useState<Protection>();
  const [mode, setMode] = useState("off");
  const [method, setMethod] = useState("signin");
  const [password, setPassword] = useState("");
  const [reviewing, setReviewing] = useState(false);
  useEffect(() => { if (loaded.data) { setSaved(loaded.data); setMode(loaded.data.mode); setMethod(loaded.data.method); } }, [loaded.data]);

  const body: UpdateProtectionInput = {
    ...(saved && mode !== saved.mode && { mode: mode as UpdateProtectionInput["mode"] }),
    ...(saved && method !== saved.method && { method: method as UpdateProtectionInput["method"] }),
    ...(password !== "" && { password }),
  };
  const dirty = Object.keys(body).length > 0;
  const needsPassword = mode !== "off" && method === "password" && !saved?.passwordSet && password === "";
  const tooShort = password !== "" && password.length < protectionLimits.passwordMin;

  return (
    <section className="card" aria-labelledby="protection-title">
      <div className="card-body stack-4">
        <div>
          <h2 className="settings-title" id="protection-title">Deployment Protection</h2>
          <p className="help">Ask visitors to get in before these addresses answer. Preview deployments are protected on new projects. Choosing production as well also covers its custom domains, and turns away anything that calls the app without a browser, such as a webhook. <Learn topic="protection" /></p>
        </div>
        {loaded.error && <ProblemNote problem={loaded.error} />}
        {!saved ? loaded.loading && <Skeleton rows={2} /> : (
          <>
            {!saved.available && <div className="well-note well-note-solo"><Icon name="triangle-alert" className="icon-sm" />This server was installed before protection existed and cannot enforce it yet. Upgrade it, then turn protection on.</div>}
            <div className="field">
              <label className="label" htmlFor="protect-mode">Protect</label>
              <div className="select select-block"><select id="protect-mode" value={mode} onChange={(e) => setMode(e.target.value)}>{modes.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
            </div>
            {mode !== "off" && (
              <div className="field">
                <label className="label" htmlFor="protect-method">Visitors get in with</label>
                <div className="select select-block"><select id="protect-method" value={method} onChange={(e) => setMethod(e.target.value)}>{methods.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
                <p className="help">{method === "signin" ? "A visitor signs in to this Basecamp and is let in when their account is a member of the project (the owner always is). Access lasts 12 hours." : "One password for everyone who should see it. It is stored hashed and cannot be read back. Wrong guesses are limited."}</p>
              </div>
            )}
            {mode !== "off" && method === "password" && (
              <div className="field">
                <label className="label" htmlFor="protect-password">Shared password</label>
                <input className="input" id="protect-password" type="password" autoComplete="new-password" maxLength={protectionLimits.passwordMax} value={password} onChange={(e) => setPassword(e.target.value)}
                  placeholder={saved.passwordSet ? "Saved. Type a new one to replace it." : `At least ${protectionLimits.passwordMin} characters`} aria-invalid={tooShort || undefined} />
                <p className="help">Changing the password signs everyone out of the protected addresses.</p>
              </div>
            )}
            {(needsPassword || tooShort) && <div className="note-bad" role="alert"><Icon name="circle-alert" /><div className="note-bad-title">{tooShort ? `The password needs at least ${protectionLimits.passwordMin} characters.` : "Choose a shared password to use this method."}</div></div>}
          </>
        )}
      </div>
      {saved && (
        <div className="card-foot">
          <span>{dirty ? "Unsaved changes" : "Saved"}</span>
          <button className="btn btn-primary" type="button" disabled={!dirty || needsPassword || tooShort} onClick={() => setReviewing(true)}>Review and Save</button>
        </div>
      )}
      {reviewing && (
        <PlanDialog title="Change Deployment Protection" submitLabel="Save" busyLabel="Saving…" onClose={() => setReviewing(false)}
          lede="This is what saving would do."
          plan={(signal) => api.protectionSet({ params: { project }, body, dryRun: true, signal })}
          run={async () => {
            const p = await api.protectionSet({ params: { project }, body });
            setSaved(p); setMode(p.mode); setMethod(p.method); setPassword(""); setReviewing(false);
            toast(p.mode === "off" ? "Protection is off." : "Protection is saved.");
          }} />
      )}
    </section>
  );
}
