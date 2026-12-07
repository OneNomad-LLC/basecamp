import { useEffect, useState, type ReactNode } from "react";
import type { App } from "@onenomad/schema/entities/app";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { backupTone, dataTone } from "../data.ts";
import { statusLabel } from "../format.ts";
import { CopyButton, Dialog, Icon, ProblemNote } from "../ui.tsx";

/** A database's or bucket's state: `running` here is the healthy one. */
export function DataStatus({ status, label, backup = false }: { status: string; label?: string; backup?: boolean }) {
  return <span className="status" data-s={backup ? backupTone(status) : dataTone(status)}><span className="dot" />{label ?? statusLabel(status)}</span>;
}

/** Runs `reload` every few seconds while `active`: a database or bucket that is still being made, a backup that is still running. */
export function useWhile(active: boolean, reload: () => void, ms = 2500): void {
  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, ms);
    return () => clearInterval(t);
  }, [active, reload, ms]);
}

/** A labelled value with a copy button; `secret` hides it until Reveal (the copy button still copies the whole). */
export function ValueRow({ label, value, shown, secret = false }: { label: string; value: string; shown?: string; secret?: boolean }) {
  const [reveal, setReveal] = useState(false);
  const text = secret && !reveal ? (shown ?? "•".repeat(12)) : value;
  return (
    <div className="value-row">
      <span className="label">{label}</span>
      <div className="cmd"><code aria-label={secret && !reveal ? `${label} (hidden)` : undefined}>{text}</code>
        {secret && <button className="btn btn-ghost" type="button" aria-pressed={reveal} onClick={() => setReveal(!reveal)}><Icon name="eye" /><span className="copy-label">{reveal ? "Hide" : "Reveal"}</span></button>}
        <CopyButton text={value} /></div>
    </div>
  );
}

/** The project's apps, for choosing which one to attach to. */
export function useProjectApps(project: string): { apps: App[] | undefined; error: Problem | undefined } {
  const l = useLoad((signal) => api.appsList({ params: { project }, query: { limit: 100 }, signal }).then((r) => r.items), [project]);
  return { apps: l.data, error: l.error };
}

/** One call in a dialog: a form with a primary button, the API's refusal shown as it words it. */
export function ActionDialog({ title, lede, submit, busyLabel, onClose, run, canSubmit = true, children, wide = false }: {
  title: string; lede?: ReactNode; submit: string; busyLabel: string; onClose: () => void; run: () => Promise<void>; canSubmit?: boolean; children: ReactNode; wide?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const go = async () => {
    setBusy(true);
    setProblem(undefined);
    try { await run(); } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title={title} lede={lede} wide={wide} onClose={onClose} onSubmit={() => { if (!busy && canSubmit) void go(); }}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !canSubmit}>{busy ? busyLabel : submit}</button></>}>
      {children}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/** Choose one of the project's apps. */
export function AppSelect({ id, apps, value, onChange }: { id: string; apps: App[] | undefined; value: string; onChange: (slug: string) => void }) {
  return (
    <div className="select select-block">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={!apps}>
        <option value="">{apps ? (apps.length ? "Choose an app" : "This project has no apps yet") : "Loading…"}</option>
        {apps?.map((a) => <option key={a.id} value={a.slug}>{a.name}</option>)}
      </select>
    </div>
  );
}
