import { useEffect, useState } from "react";
import type { Backup, BackupSettings } from "@onenomad/schema/entities/backup";
import { backupLimits } from "@onenomad/schema/entities/backup";
import { api, problemOf, useLoad, validationProblem, type Problem } from "../api.ts";
import { backupKindNote, backupStatusLabel, bytes, newestFirst, remoteLabel } from "../data.ts";
import { ago, agoInline } from "../format.ts";
import { Icon, Learn, Menu, ProblemNote, toast } from "../ui.tsx";
import { DataStatus, useWhile } from "./data-parts.tsx";
import { PlanDialog } from "./parts.tsx";

// Server > Backups, for the owner: when the daily backup runs, how many are kept, the off-server S3 copy (its secret key is write-only), a backup now, and every
// backup of the server's own database and of each Postgres database. Restoring one database is on the database's page.

interface Draft { dailyAt: string; keepDaily: string; keepWeekly: string; off: boolean; endpoint: string; region: string; bucket: string; accessKeyId: string; prefix: string; secret: string }

const draftOf = (s: BackupSettings): Draft => ({
  dailyAt: s.dailyAt, keepDaily: String(s.keepDaily), keepWeekly: String(s.keepWeekly), off: !!s.offServer,
  endpoint: s.offServer?.endpoint ?? "", region: s.offServer?.region ?? "", bucket: s.offServer?.bucket ?? "", accessKeyId: s.offServer?.accessKeyId ?? "", prefix: s.offServer?.prefix ?? "", secret: "",
});

function Schedule({ settings, onSaved }: { settings: BackupSettings; onSaved: (s: BackupSettings) => void }) {
  const [d, setD] = useState<Draft>(draftOf(settings));
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const [test, setTest] = useState<{ ok: boolean; error: string | null }>();
  useEffect(() => setD(draftOf(settings)), [settings]);
  const set = (k: keyof Draft) => (e: { target: { value: string } }) => setD((cur) => ({ ...cur, [k]: e.target.value }));
  const saved = draftOf(settings);
  const dirty = (Object.keys(d) as (keyof Draft)[]).some((k) => d[k] !== saved[k]);
  const days = Number(d.keepDaily), weeks = Number(d.keepWeekly);
  const numbersOk = Number.isInteger(days) && days >= 1 && days <= backupLimits.keepDailyMax && Number.isInteger(weeks) && weeks >= 0 && weeks <= backupLimits.keepWeeklyMax;
  const targetOk = !d.off || (!!d.endpoint.trim() && !!d.region.trim() && !!d.bucket.trim() && !!d.accessKeyId.trim() && (!!d.secret || !!settings.offServer));

  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    setTest(undefined);
    try {
      const next = await api.backupsSettingsUpdate({ body: {
        dailyAt: d.dailyAt, keepDaily: days, keepWeekly: weeks,
        offServer: d.off ? { endpoint: d.endpoint.trim(), region: d.region.trim(), bucket: d.bucket.trim(), accessKeyId: d.accessKeyId.trim(), prefix: d.prefix.trim(), ...(d.secret ? { secretAccessKey: d.secret } : {}) } : null,
      } });
      onSaved(next);
      toast("Backup settings saved.");
    } catch (e) { setProblem(validationProblem(e)); }
    setBusy(false);
  };
  const runTest = async () => {
    setTesting(true);
    setTest(undefined);
    try { setTest(await api.backupsTestTarget({})); } catch (e) { setTest({ ok: false, error: problemOf(e).message }); }
    setTesting(false);
  };

  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }} aria-labelledby="backup-settings-title">
      <div className="card-body stack-4">
        <div><h2 className="settings-title" id="backup-settings-title">Backups</h2><p className="help">The server's own database and every Postgres database are dumped once a day. Dumps stay on this server, and can also be copied to a bucket elsewhere so a lost server is not a lost backup. <Learn topic="backups" /></p></div>
        <div className="field-grid">
          <div className="field"><label className="label" htmlFor="bk-at">Daily at (server time)</label><input className="input mono" id="bk-at" type="time" value={d.dailyAt} onChange={set("dailyAt")} /></div>
          <div className="field"><label className="label" htmlFor="bk-days">Daily kept</label><input className="input mono input-num" id="bk-days" inputMode="numeric" value={d.keepDaily} onChange={(e) => setD({ ...d, keepDaily: e.target.value.replace(/\D/g, "") })} aria-invalid={!numbersOk || undefined} /></div>
          <div className="field"><label className="label" htmlFor="bk-weeks">Weekly kept</label><input className="input mono input-num" id="bk-weeks" inputMode="numeric" value={d.keepWeekly} onChange={(e) => setD({ ...d, keepWeekly: e.target.value.replace(/\D/g, "") })} aria-invalid={!numbersOk || undefined} /></div>
        </div>
        {!numbersOk && <span className="field-error">Keep 1 to {backupLimits.keepDailyMax} daily and 0 to {backupLimits.keepWeeklyMax} weekly backups.</span>}
        <label className="choice-row card" htmlFor="bk-off">
          <span className="choice-text"><span className="choice-title">Copy to another server</span><span className="help">An S3-compatible bucket you own, off this machine. A failed copy keeps the local file and is shown in the list.</span></span>
          <input className="switch" id="bk-off" type="checkbox" role="switch" checked={d.off} onChange={(e) => setD({ ...d, off: e.target.checked })} />
        </label>
        {d.off && (
          <div className="field-grid">
            <div className="field field-wide"><label className="label" htmlFor="bk-endpoint">Endpoint</label><input className="input mono" id="bk-endpoint" autoComplete="off" spellCheck={false} placeholder="https://s3.eu-central-1.amazonaws.com" value={d.endpoint} onChange={set("endpoint")} /></div>
            <div className="field"><label className="label" htmlFor="bk-region">Region</label><input className="input mono" id="bk-region" autoComplete="off" spellCheck={false} placeholder="eu-central-1" value={d.region} onChange={set("region")} /></div>
            <div className="field"><label className="label" htmlFor="bk-bucket">Bucket</label><input className="input mono" id="bk-bucket" autoComplete="off" spellCheck={false} value={d.bucket} onChange={set("bucket")} /></div>
            <div className="field"><label className="label" htmlFor="bk-key">Access key ID</label><input className="input mono" id="bk-key" autoComplete="off" spellCheck={false} value={d.accessKeyId} onChange={set("accessKeyId")} /></div>
            <div className="field">
              <label className="label" htmlFor="bk-secret">Secret access key</label>
              <input className="input mono" id="bk-secret" type="password" autoComplete="new-password" spellCheck={false} placeholder={settings.offServer ? "Saved. Leave empty to keep it" : ""} value={d.secret} onChange={set("secret")} />
              <span className="help">Write-only: it is stored encrypted and never shown again.</span>
            </div>
            <div className="field field-wide"><label className="label" htmlFor="bk-prefix">Folder in the bucket <span className="fg-3">optional</span></label><input className="input mono" id="bk-prefix" autoComplete="off" spellCheck={false} placeholder="nomad/" value={d.prefix} onChange={set("prefix")} /></div>
          </div>
        )}
        {test && (test.ok
          ? <div className="well-note well-note-solo" role="status"><Icon name="circle-check" className="icon-sm" />The bucket accepted a test file and let it go again.</div>
          : <ProblemNote problem={{ message: "The off-server bucket did not work.", ...(test.error ? { hint: test.error } : {}) }} />)}
        {problem && <ProblemNote problem={problem} />}
      </div>
      <div className="card-foot">
        <span>{dirty ? "Unsaved changes" : settings.lastDailyOn ? `Last daily backup on ${settings.lastDailyOn}` : "No daily backup yet"}</span>
        <span className="btn-row">
          {settings.offServer && <button className="btn" type="button" onClick={() => void runTest()} disabled={testing || dirty} title={dirty ? "Save first: the test uses the saved target" : undefined}>{testing ? "Testing…" : "Test"}</button>}
          <button className="btn btn-primary" type="submit" disabled={!dirty || busy || !numbersOk || !targetOk}>{busy ? "Saving…" : "Save"}</button>
        </span>
      </div>
    </form>
  );
}

function BackupList() {
  const [items, setItems] = useState<Backup[]>();
  const [cursor, setCursor] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const [running, setRunning] = useState(false);
  const [deleting, setDeleting] = useState<Backup>();
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    api.backupsList({ query: { limit: 20 }, signal: ac.signal }).then((r) => { setItems(r.items); setCursor(r.nextCursor); setProblem(undefined); }, (e: unknown) => { if (!ac.signal.aborted) setProblem(problemOf(e)); });
    return () => ac.abort();
  }, [tick]);
  useWhile(!!items?.some((b) => b.status === "running"), () => setTick((n) => n + 1));
  const now = async () => {
    setRunning(true);
    setProblem(undefined);
    try { await api.backupsRun({ body: {} }); toast("Backups started. They run in the background."); setTick((n) => n + 1); } catch (e) { setProblem(problemOf(e)); }
    setRunning(false);
  };
  const more = async () => {
    if (!cursor) return;
    try { const r = await api.backupsList({ query: { limit: 20, cursor } }); setItems((cur) => [...(cur ?? []), ...r.items]); setCursor(r.nextCursor); } catch (e) { setProblem(problemOf(e)); }
  };
  const sorted = newestFirst(items ?? []);
  return (
    <section className="card" aria-label="All backups">
      {deleting && (
        <PlanDialog title="Delete Backup" danger submitLabel="Delete Backup" busyLabel="Deleting…" onClose={() => setDeleting(undefined)}
          lede={<>Delete the backup of <span className="mono">{deleting.target}</span> taken {agoInline(deleting.startedAt)}. The copy in the off-server bucket, if there is one, is left.</>}
          plan={(signal) => api.backupsDelete({ params: { backup: deleting.id }, dryRun: true, signal })}
          run={async () => { await api.backupsDelete({ params: { backup: deleting.id } }); toast("Backup deleted."); setDeleting(undefined); setTick((n) => n + 1); }} />
      )}
      <div className="card-head">
        <h2 className="card-title">All Backups</h2>
        <div className="card-actions"><button className="btn" type="button" onClick={() => void now()} disabled={running}><Icon name="database-backup" />{running ? "Starting…" : "Back Up Now"}</button></div>
      </div>
      {problem && <div className="card-body"><ProblemNote problem={problem} /></div>}
      {!items ? !problem && <div className="card-body fg-2">Loading…</div> : sorted.length === 0 ? <div className="card-body fg-2">No backups yet. The first runs at the time above, or press Back Up Now.</div> : (
        <div>
          <div className="list-row bak-row list-head"><div>Target</div><div data-c="size">Size</div><div>Status</div><div data-c="remote">Off-server copy</div><div /></div>
          {sorted.map((b) => (
            <div className="list-row bak-row" key={b.id}>
              <div className="two-line"><span className="mono truncate">{b.target}</span><span className="fg-2 text-sm" title={b.startedAt}>{backupKindNote(b.kind) && `${backupKindNote(b.kind)} · `}{ago(b.startedAt)} · {b.trigger === "manual" ? "by hand" : "scheduled"}</span></div>
              <div data-c="size" className="num fg-2">{bytes(b.sizeBytes)}</div>
              <div className="two-line"><DataStatus status={b.status} label={backupStatusLabel(b.status)} backup />{b.status === "failed" && b.error && <span className="fg-2 text-sm truncate" title={b.error}>{b.error}</span>}</div>
              <div data-c="remote" className="two-line"><span className="fg-2">{remoteLabel(b.remote)}</span>{b.remote.status === "failed" && b.remote.error && <span className="fg-2 text-sm truncate" title={b.remote.error}>{b.remote.error}</span>}</div>
              <Menu label={`Actions for the backup of ${b.target}`} items={b.status === "running" ? [] : [{ label: "Delete", icon: "trash-2", danger: true, onSelect: () => setDeleting(b) }]} />
            </div>
          ))}
          {cursor && <div className="card-body"><button className="btn load-more" type="button" onClick={() => void more()}>Load More</button></div>}
        </div>
      )}
    </section>
  );
}

export function BackupsCard() {
  const settings = useLoad((signal) => api.backupsSettingsGet({ signal }), []);
  const [saved, setSaved] = useState<BackupSettings>();
  const current = saved ?? settings.data;
  return (
    <div className="stack-6">
      {settings.error && <ProblemNote problem={settings.error} />}
      {current && <Schedule settings={current} onSaved={setSaved} />}
      <BackupList />
    </div>
  );
}
