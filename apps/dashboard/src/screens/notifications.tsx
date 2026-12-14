import { useState } from "react";
import { notificationEvents, smtpTlsModes, type Channel, type SmtpSettings } from "@onenomad/schema/entities/notification";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { ago } from "../format.ts";
import { Dialog, Icon, Learn, Menu, ProblemNote, Skeleton, toast } from "../ui.tsx";
import { PlanDialog } from "./parts.tsx";

// Notifications (F24): where deploy failures, apps going down and recovering, cron failures and backup failures are sent. `ChannelsCard` is a project's
// channels (project settings, a project admin's) or, with no project, the server's own (Settings, the owner's); `SmtpCard` is what email channels send through.
// A webhook's address carries a token, so the API only ever shows it masked: it is typed here once and never read back.

const eventLabel: Record<string, string> = { "deploy.failed": "Deploy failed", "app.down": "App down and recovered", "cron.failed": "Cron failed", "backup.failed": "Backup failed", "domain.misconfigured": "Domain misconfigured and recovered", "update.waiting": "Server update waiting (breaking changes)", "disk.high": "Server disk 85% full" };
type EventName = (typeof notificationEvents)[number];

/** `null`: the server's own channels. */
const list = (project: string | null, signal: AbortSignal) => (project ? api.notificationsList({ params: { project }, signal }) : api.notificationsServerList({ signal }));
const deliveries = (project: string | null, signal: AbortSignal) => (project ? api.notificationsDeliveries({ params: { project }, signal }) : api.notificationsServerDeliveries({ signal }));

function AddChannelDialog({ project, onClose, onAdded }: { project: string | null; onClose: () => void; onAdded: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"webhook" | "email">("webhook");
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<"slack" | "discord" | "json">("slack");
  const [to, setTo] = useState("");
  const [events, setEvents] = useState<EventName[]>([...notificationEvents]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const ready = name.trim() && (kind === "webhook" ? url.trim() : to.trim());
  const add = async () => {
    setBusy(true);
    setProblem(undefined);
    const body = kind === "webhook" ? { name: name.trim(), kind, url: url.trim(), format, events } : { name: name.trim(), kind, to: to.split(/[,\s]+/).filter(Boolean), events };
    try {
      if (project) await api.notificationsCreate({ params: { project }, body }); else await api.notificationsServerCreate({ body });
      toast(`${name.trim()} is added. Send a test message to check it.`);
      onAdded();
      onClose();
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };
  return (
    <Dialog title="Add Channel" onClose={onClose} onSubmit={() => { if (!busy && ready) void add(); }}
      lede={project ? "Messages about this project go here." : "Messages about the server itself and about every project go here: one channel with App down covers every app."}
      foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit" disabled={busy || !ready}>{busy ? "Adding…" : "Add Channel"}</button></>}>
      <div className="field"><label className="label" htmlFor="ch-name">Name</label><input className="input" id="ch-name" maxLength={60} autoComplete="off" placeholder="team-chat" value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="field"><label className="label" htmlFor="ch-kind">Kind</label>
        <div className="select select-block"><select id="ch-kind" value={kind} onChange={(e) => setKind(e.target.value as "webhook")}><option value="webhook">Webhook (Slack, Discord or JSON)</option><option value="email">Email</option></select></div></div>
      {kind === "webhook" ? (
        <>
          <div className="field"><label className="label" htmlFor="ch-url">Webhook address</label><input className="input mono" id="ch-url" type="password" autoComplete="off" spellCheck={false} placeholder="https://hooks.slack.com/services/…" value={url} onChange={(e) => setUrl(e.target.value)} /><span className="help">It carries a token, so it is saved encrypted and shown masked afterwards.</span></div>
          <div className="field"><label className="label" htmlFor="ch-format">Format</label>
            <div className="select select-block"><select id="ch-format" value={format} onChange={(e) => setFormat(e.target.value as "slack")}><option value="slack">Slack</option><option value="discord">Discord</option><option value="json">Plain JSON</option></select></div></div>
        </>
      ) : (
        <div className="field"><label className="label" htmlFor="ch-to">Send to</label><input className="input" id="ch-to" autoComplete="off" placeholder="dev@example.com, ops@example.com" value={to} onChange={(e) => setTo(e.target.value)} /><span className="help">Needs the SMTP settings in the server's Settings.</span></div>
      )}
      <fieldset className="field"><legend className="label">Tell it about</legend>
        {notificationEvents.map((ev) => (
          <label className="choice" key={ev}><input className="check" type="checkbox" checked={events.includes(ev)} onChange={(e) => setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))} /><span className="choice-text">{eventLabel[ev]}</span></label>
        ))}
      </fieldset>
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

export function ChannelsCard({ project, title = "Notifications" }: { project: string | null; title?: string }) {
  const channels = useLoad((signal) => list(project, signal), [project]);
  const recent = useLoad((signal) => deliveries(project, signal), [project]);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Channel | null>(null);
  const [problem, setProblem] = useState<Problem>();
  const [busy, setBusy] = useState<string | null>(null);

  const setEvents = async (c: Channel, events: string[]) => {
    setBusy(c.id);
    setProblem(undefined);
    try {
      const body = { events: events as EventName[] };
      if (project) await api.notificationsUpdate({ params: { project, channel: c.id }, body }); else await api.notificationsServerUpdate({ params: { channel: c.id }, body });
      channels.reload();
    } catch (e) { setProblem(problemOf(e)); }
    setBusy(null);
  };
  const test = async (c: Channel) => {
    setProblem(undefined);
    try {
      const r = project ? await api.notificationsTest({ params: { project, channel: c.id } }) : await api.notificationsServerTest({ params: { channel: c.id } });
      if (r.ok) toast(`A test message was sent to ${c.name}.`); else setProblem({ message: `The test message to ${c.name} did not arrive: ${r.error ?? "unknown reason"}` });
    } catch (e) { setProblem(problemOf(e)); }
  };
  const reload = () => { channels.reload(); recent.reload(); };

  return (
    <section className="card" aria-labelledby="notify-title">
      {adding && <AddChannelDialog project={project} onClose={() => setAdding(false)} onAdded={reload} />}
      {removing && (
        <PlanDialog title="Delete Channel" danger submitLabel="Delete Channel" busyLabel="Deleting…" onClose={() => setRemoving(null)}
          lede={<>Stop sending to <b>{removing.name}</b>.</>}
          plan={(signal) => (project ? api.notificationsDelete({ params: { project, channel: removing.id }, dryRun: true, signal }) : api.notificationsServerDelete({ params: { channel: removing.id }, dryRun: true, signal }))}
          run={async () => { if (project) await api.notificationsDelete({ params: { project, channel: removing.id } }); else await api.notificationsServerDelete({ params: { channel: removing.id } }); toast(`${removing.name} is deleted.`); setRemoving(null); reload(); }} />
      )}
      <div className="card-head">
        <h2 className="card-title" id="notify-title">{title}</h2>
        <div className="card-actions"><button className="btn" type="button" onClick={() => setAdding(true)} disabled={!channels.data}><Icon name="plus" />Add Channel</button></div>
      </div>
      <div className="card-body stack-4">
        <p className="help">{project ? "Deploy failures, apps going down and coming back, failed cron jobs and failed backups of this project, sent to a Slack, Discord or JSON webhook, or by email. Each event can be turned off per channel." : "The server's own events, such as a failed backup of the platform's database, and every project's: a channel here with App down tells you when any app on the server stops answering, with nothing to add per project."} <Learn topic="notifications" /></p>
        {(channels.error ?? problem) && <ProblemNote problem={(channels.error ?? problem)!} />}
        {!channels.data ? channels.loading && <Skeleton rows={2} /> : channels.data.items.length === 0 ? <div className="empty">No channels yet.</div> : (
          <div className="stack-4">
            {channels.data.items.map((c) => (
              <div className="stack-2" key={c.id}>
                <div className="card-head">
                  <div><span className="medium">{c.name}</span> <span className="fg-2">{c.kind === "email" ? c.to.join(", ") : `${c.url} (${c.format})`}</span></div>
                  <Menu label={`Actions for ${c.name}`} items={[{ label: "Send test message", icon: "bell", onSelect: () => void test(c) }, { label: "Delete", icon: "trash-2", onSelect: () => setRemoving(c), danger: true }]} />
                </div>
                <div>
                  {notificationEvents.map((ev) => (
                    <label className="choice" key={ev}><input className="check" type="checkbox" disabled={busy === c.id} checked={c.events.includes(ev)} onChange={(e) => void setEvents(c, e.target.checked ? [...c.events, ev] : c.events.filter((x) => x !== ev))} /><span className="choice-text">{eventLabel[ev]}</span></label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
        {recent.data && recent.data.items.length > 0 && (
          <details>
            <summary className="fg-2">Recent deliveries ({recent.data.items.length})</summary>
            <div className="stack-2 mt-2">
              {recent.data.items.map((d) => <div className="fg-2" key={d.id}>{ago(d.createdAt)}: <span className="mono">{d.event}</span> to {d.channelName}, {d.status}{d.attempts > 1 ? ` after ${d.attempts} tries` : ""}{d.lastError ? ` (${d.lastError})` : ""}</div>)}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}

/** The owner's switch for webhooks to private network addresses (refused by default, so a project admin cannot aim one at the server's internal services). */
export function PrivateTargetsCard() {
  const loaded = useLoad((signal) => api.notificationsSettingsGet({ signal }), []);
  const [problem, setProblem] = useState<Problem>();
  const change = async (allowPrivateWebhookTargets: boolean) => {
    setProblem(undefined);
    try { await api.notificationsSettingsUpdate({ body: { allowPrivateWebhookTargets } }); loaded.reload(); } catch (e) { setProblem(problemOf(e)); }
  };
  return (
    <section className="card" aria-labelledby="private-title">
      <label className="choice-row" htmlFor="private-targets">
        <span className="choice-text">
          <span className="settings-title" id="private-title">Webhooks to private addresses</span>
          <span className="help">Off: a webhook to a loopback, private or link-local address is refused, so a project admin cannot aim one at this server's internal services. Turn it on for a receiver on your own network.</span>
        </span>
        <input className="switch" id="private-targets" type="checkbox" role="switch" checked={loaded.data?.allowPrivateWebhookTargets ?? false} disabled={!loaded.data} onChange={(e) => void change(e.target.checked)} />
      </label>
      {(loaded.error ?? problem) && <div className="card-body"><ProblemNote problem={(loaded.error ?? problem)!} /></div>}
    </section>
  );
}

/** The owner's SMTP settings: host, port, how it is encrypted, the sign-in and the sender; a test email; removal. */
export function SmtpCard() {
  const loaded = useLoad((signal) => api.notificationsSmtpGet({ signal }), []);
  const saved: SmtpSettings | null | undefined = loaded.data?.smtp;
  const [draft, setDraft] = useState<{ host: string; port: string; tls: string; username: string; password: string; from: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState<Problem>();
  const form = draft ?? { host: saved?.host ?? "", port: String(saved?.port ?? 587), tls: saved?.tls ?? "starttls", username: saved?.username ?? "", password: "", from: saved?.from ?? "" };
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setDraft({ ...form, [k]: e.target.value });

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setProblem(undefined);
    try { await fn(); } catch (e) { setProblem(problemOf(e)); }
    setBusy("");
  };
  const save = () => run("save", async () => {
    await api.notificationsSmtpUpdate({ body: { host: form.host.trim(), port: Number(form.port), tls: form.tls as "tls", from: form.from.trim(), username: form.username.trim() || null, ...(form.password && { password: form.password }) } });
    setDraft(null); loaded.reload(); toast("Email settings saved.");
  });
  const test = () => run("test", async () => {
    const r = await api.notificationsSmtpTest({ body: {} });
    if (r.ok) toast(`A test email was sent to ${r.to}.`); else setProblem({ message: `The test email to ${r.to} was not sent: ${r.error ?? "unknown reason"}` });
  });
  const remove = () => run("remove", async () => { await api.notificationsSmtpDelete({}); setDraft(null); loaded.reload(); toast("Email settings removed."); });

  return (
    <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }} aria-labelledby="smtp-title">
      <div className="card-body stack-4">
        <div><h2 className="settings-title" id="smtp-title">Email (SMTP)</h2><p className="help">What email notification channels send through. Without it, channels can only be webhooks.</p></div>
        {loaded.error && <ProblemNote problem={loaded.error} />}
        <div className="field"><label className="label" htmlFor="smtp-host">Mail server</label><input className="input mono" id="smtp-host" autoComplete="off" placeholder="smtp.example.com" value={form.host} onChange={set("host")} /></div>
        <div className="field"><label className="label" htmlFor="smtp-port">Port</label><input className="input mono" id="smtp-port" inputMode="numeric" value={form.port} onChange={set("port")} /></div>
        <div className="field"><label className="label" htmlFor="smtp-tls">Encryption</label>
          <div className="select select-block"><select id="smtp-tls" value={form.tls} onChange={set("tls")}>{smtpTlsModes.map((m) => <option key={m} value={m}>{m === "tls" ? "TLS from the start (port 465)" : m === "starttls" ? "STARTTLS (port 587)" : "None (plain text)"}</option>)}</select></div></div>
        <div className="field"><label className="label" htmlFor="smtp-user">Username</label><input className="input" id="smtp-user" autoComplete="off" value={form.username} onChange={set("username")} /></div>
        <div className="field"><label className="label" htmlFor="smtp-pass">Password</label><input className="input" id="smtp-pass" type="password" autoComplete="new-password" placeholder={saved?.passwordSet ? "Saved: leave empty to keep it" : ""} value={form.password} onChange={set("password")} /></div>
        <div className="field"><label className="label" htmlFor="smtp-from">Send from</label><input className="input" id="smtp-from" autoComplete="off" placeholder="basecamp@example.com" value={form.from} onChange={set("from")} /></div>
        {problem && <ProblemNote problem={problem} />}
      </div>
      <div className="card-foot">
        <span>{saved ? "Saved" : "Not set up"}</span>
        <span>
          {saved && <button className="btn" type="button" onClick={() => void test()} disabled={!!busy}>{busy === "test" ? "Sending…" : "Send Test Email"}</button>}
          {saved && <button className="btn" type="button" onClick={() => void remove()} disabled={!!busy}>Remove</button>}
          <button className="btn btn-primary" type="submit" disabled={!!busy || !form.host.trim() || !form.from.trim() || !Number(form.port)}>{busy === "save" ? "Saving…" : "Save"}</button>
        </span>
      </div>
    </form>
  );
}
