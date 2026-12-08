import { useCallback, useEffect, useRef, useState } from "react";
import { breakingUpTo, type ServerUpdate } from "@onenomad/schema/entities/update";
import { api, problemOf, type Problem } from "../api.ts";
import { ago, agoInline } from "../format.ts";
import { Cmd, Icon, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { useWhile } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";

// The server's own updates (Settings, the owner's): the running version, the newer release with its notes, the warning when the way to it crosses
// breaking changes, Update Now, and the two switches. The update replaces the server, so while one is under way this card keeps asking and
// expects requests to fail for a moment: it shows the last answer it had until the server is back, then the version it came back as.

const POLL_MS = 3000;
const under = (state: string) => state === "requested" || state === "running";

export function UpdateCard() {
  const [u, setU] = useState<ServerUpdate>();
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState("");
  const [away, setAway] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const loadedAs = useRef<string>(undefined); // the version this page was loaded from: after an update the dashboard itself is new too
  const asking = useRef(false);
  const last = useRef(u);
  last.current = u;

  const refresh = useCallback(async () => {
    if (asking.current) return;
    asking.current = true;
    try {
      const next = await api.serverUpdateGet({ timeoutMs: 8000 });
      loadedAs.current ??= next.version;
      setU(next);
      setAway(false);
      setProblem(undefined);
    } catch (e) {
      // While an update runs the server restarts: a request that fails then is expected, and the next one is tried.
      if (last.current && under(last.current.update.state)) setAway(true); else setProblem(problemOf(e));
    }
    asking.current = false;
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const run = u?.update;
  useWhile(!!run && under(run.state), () => void refresh(), POLL_MS);

  const act = async (what: string, call: () => Promise<ServerUpdate>) => {
    setBusy(what);
    setProblem(undefined);
    try { setU(await call()); } catch (e) { setProblem(problemOf(e)); }
    setBusy("");
  };

  const newest = u?.releases[0];
  const breaking = u && newest ? breakingUpTo(u.releases, newest.version) : [];
  const text = (lines: string) => <pre className="update-text" tabIndex={0}>{lines}</pre>;

  return (
    <section className="card" aria-labelledby="update-title">
      {confirming && u && newest && (
        <PlanDialog title="Update Now" submitLabel="Update Now" busyLabel="Starting…" danger={breaking.length > 0} confirmName={breaking.length > 0 ? newest.version : undefined} onClose={() => setConfirming(false)}
          lede={breaking.length > 0
            ? <>Update this server from <span className="mono">{u.version}</span> to <span className="mono">{newest.version}</span>. <b>This update has breaking changes</b> (in {breaking.map((r) => r.version).join(", ")}): read their notes on the card first.</>
            : <>Update this server from <span className="mono">{u.version}</span> to <span className="mono">{newest.version}</span>. The server restarts, so the dashboard and deploys stop answering for a moment. Running apps keep serving.</>}
          plan={(signal) => api.serverUpdateStart({ body: { version: newest.version, acceptBreaking: breaking.length > 0 }, dryRun: true, signal })}
          run={async () => { setU(await api.serverUpdateStart({ body: { version: newest.version, acceptBreaking: breaking.length > 0 } })); setConfirming(false); toast(`The update to ${newest.version} has started.`); }} />
      )}
      <div className="card-head">
        <h2 className="card-title" id="update-title">Updates</h2>
        <div className="card-actions"><button className="btn" type="button" onClick={() => void act("check", () => api.serverUpdateCheck({}))} disabled={!u || !!busy || (!!run && under(run.state))}><Icon name="refresh-cw" />{busy === "check" ? "Checking…" : "Check Now"}</button></div>
      </div>
      <div className="card-body stack-4">
        {problem && <ProblemNote problem={problem} />}
        {!u ? !problem && <Skeleton rows={2} /> : (
          <>
            <p>This server runs version <span className="mono medium">{u.version}</span>. <span className="fg-2">{u.checkedAt ? `Last checked ${agoInline(u.checkedAt)}.` : "Not checked yet."}</span></p>
            {loadedAs.current && loadedAs.current !== u.version && (
              <div className="well-note well-note-solo" role="status"><Icon name="info" className="icon-sm" /><span>The server now runs {u.version}. Reload the page to get its dashboard.</span><button className="btn" type="button" onClick={() => location.reload()}>Reload</button></div>
            )}
            {u.checkError && <ProblemNote problem={{ message: `The last check for updates failed: ${u.checkError}`, hint: "What is shown here is from the last check that worked." }} />}

            {u.host.finishing && !(run && under(run.state)) && <div className="well-note well-note-solo" role="status"><Icon name="loader-circle" className="icon-sm" /><span>The server is finishing the update on the host. This takes a minute and the server restarts once more.</span></div>}
            {u.host.command && <ProblemNote problem={{ message: "The host still needs one more step from this update.", hint: "Run this on the server:" }} />}
            {u.host.command && <Cmd text={u.host.command} prompt />}
            {run && under(run.state) && !run.notPickedUp && (
              <div className="well-note well-note-solo" role="status"><Icon name="loader-circle" className="icon-sm" />
                {away ? `Updating to ${run.version}. The server is restarting and does not answer right now; this page keeps trying.`
                  : run.state === "requested" ? `Waiting for the server to start the update to ${run.version}.`
                  : `Updating to ${run.version}. The server restarts during the update; this page keeps checking.`}
              </div>
            )}
            {run && run.notPickedUp && <ProblemNote problem={{ message: `The update to ${run.version} was asked for ${run.requestedAt ? agoInline(run.requestedAt) : "a while ago"} and has not started.`, hint: `Check that the updater is running on the server, or run the update there: \`${u.command ?? "sudo camp-admin upgrade --version <version>"}\`. You can also ask again with Update Now.` }} />}
            {run && run.state === "succeeded" && <div className="banner-ok" role="status"><Icon name="circle-check" /><span>Updated to version {run.version}{run.finishedAt ? ` ${agoInline(run.finishedAt)}` : ""}.</span></div>}
            {run && run.state === "failed" && (
              <>
                <ProblemNote problem={{ message: `The update to ${run.version} failed${run.code ? ` (${run.code})` : ""}${run.finishedAt ? ` ${agoInline(run.finishedAt)}` : ""}.`, ...(run.message ? { hint: run.message } : {}) }} />
                {run.log.length > 0 && <div><div className="label">The end of the update's log</div>{text(run.log.join("\n"))}</div>}
              </>
            )}
            {run && run.state === "running" && run.log.length > 0 && text(run.log.slice(-15).join("\n"))}

            {!newest ? u.checkedAt && !u.checkError && <p className="fg-2">This is the newest release.</p> : (
              <>
                <div>
                  <div className="settings-title">Version {newest.version} is available</div>
                  <p className="help">{newest.publishedAt ? `Published ${ago(newest.publishedAt)}. ` : ""}{u.releases.length > 1 ? `${u.releases.length} releases are newer than this server. ` : ""}{newest.url && <a className="link" href={newest.url} target="_blank" rel="noopener noreferrer">Release Page <Icon name="external-link" className="icon-sm" /></a>}</p>
                </div>
                {breaking.length > 0 && (
                  <div className="stack-2">
                    <div className="well-note well-note-solo" role="alert"><Icon name="triangle-alert" className="icon-sm" /><span><b>Breaking changes.</b> This update includes {breaking.length === 1 ? "a release" : "releases"} that may need you to change something first: {breaking.map((r) => r.version).join(", ")}. Read the notes below before you update.</span></div>
                    {breaking.map((r) => <div key={r.version}><div className="label">Version {r.version}: breaking changes</div>{text(r.notes.trim() || "This release has a higher major version and no notes.")}</div>)}
                  </div>
                )}
                {!newest.breaking && newest.notes.trim() && <div><div className="label">What is new in {newest.version}</div>{text(newest.notes.trim())}</div>}
                {u.canUpdate
                  ? <div><button className="btn btn-primary" type="button" onClick={() => setConfirming(true)} disabled={!!busy || (under(run!.state) && !run!.notPickedUp)}>Update Now</button></div>
                  : <div className="stack-2"><p className="help">This server has no updater, so the update is run on the server itself:</p><Cmd text={u.command ?? ""} prompt /></div>}
              </>
            )}

            <label className="choice" htmlFor="update-auto">
              <input className="check" id="update-auto" type="checkbox" checked={u.updateAutomatically} disabled={!!busy} onChange={(e) => void act("auto", () => api.serverUpdateSettings({ body: { updateAutomatically: e.target.checked } }))} />
              <span className="choice-text"><span className="choice-title">Update Automatically</span><span className="help">Installs a newer release when a check finds one; the server restarts for it. A release with breaking changes is never installed automatically: it waits for you here.</span></span>
            </label>
          </>
        )}
      </div>
      {u && (
        <label className="choice-row" htmlFor="update-check">
          <span className="choice-text">
            <span className="choice-title">Check Automatically</span>
            <span className="help">Every 6 hours, asks GitHub whether there is a newer release. The request is anonymous and says nothing about this server.</span>
          </span>
          <input className="switch" id="update-check" type="checkbox" role="switch" checked={u.checkAutomatically} disabled={!!busy} onChange={(e) => void act("check-auto", () => api.serverUpdateSettings({ body: { checkAutomatically: e.target.checked } }))} />
        </label>
      )}
    </section>
  );
}
