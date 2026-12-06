import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import type { Actor as ActorValue } from "@onenomad/schema/entities/actor";
import type { Problem } from "./api.ts";
import { hue, statusLabel, statusTone } from "./format.ts";
import { icons } from "./icons.ts";
import { learnPath, type LearnTopic } from "./learn.ts";
import { Link } from "./router.tsx";

export function Icon({ name, className = "" }: { name: string; className?: string }) {
  return <svg className={`icon ${className}`} viewBox="0 0 24 24" aria-hidden="true" dangerouslySetInnerHTML={{ __html: icons[name] ?? "" }} />;
}

/** A link to the guide section that explains the screen it sits on; it opens in the dashboard's own Docs page. */
export function Learn({ topic }: { topic: LearnTopic }) {
  return <Link className="link learn" to={learnPath(topic)}><Icon name="book-open" className="icon-sm" /> Learn more</Link>;
}

export function Status({ status }: { status: string }) {
  return <span className="status" data-s={statusTone(status)}><span className="dot" />{statusLabel(status)}</span>;
}

/** Who an actor is, in words: the API's label (a person's email, a token's name), or what is left once it was deleted. */
export function actorName(actor: ActorValue): { name: string; agent: boolean; userId: string | null } {
  const label = "label" in actor && typeof actor.label === "string" ? actor.label : null;
  const userId = "userId" in actor && typeof actor.userId === "string" ? actor.userId : null;
  if (actor.type === "token") return { name: label ?? "deleted token", agent: true, userId };
  if (actor.type === "user") return { name: label ?? "deleted user", agent: false, userId };
  return { name: label ?? actor.type, agent: true, userId }; // a kind of actor this version does not know: shown as its type
}

/** People are round, agents (tokens) are square. */
export function ActorMark({ actor }: { actor: ActorValue }) {
  const a = actorName(actor);
  return a.agent
    ? <span className="agent" role="img" aria-label={`Token ${a.name}`}><Icon name="sparkle" className="icon-xs" /></span>
    : <span className="avatar" style={{ "--h": hue(a.userId ?? a.name) } as CSSProperties} role="img" aria-label={a.name} />;
}

export function Actor({ actor }: { actor: ActorValue }) {
  const a = actorName(actor);
  return <span className="actor"><ActorMark actor={actor} /><span className={a.agent ? "mono truncate" : "truncate"}>{a.name}</span></span>;
}

/** A coloured placeholder, or the image at `src` (a GitHub avatar) when it loads. */
export function Avatar({ id, label, src }: { id: string; label?: string; src?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) return <img className="avatar" src={src} alt={label ?? ""} aria-hidden={label ? undefined : true} onError={() => setFailed(true)} />;
  return <span className="avatar" style={{ "--h": hue(id) } as CSSProperties} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} />;
}

export function EnvPill({ kind, current }: { kind: string; current?: boolean }) {
  return kind === "production"
    ? <span className={`pill${current ? " pill-current" : ""}`}><Icon name="circle-arrow-up" className="icon-sm" />Production</span>
    : <span className="pill"><Icon name="eye" className="icon-sm" />{kind.charAt(0).toUpperCase() + kind.slice(1)}</span>;
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard refused: the text stays selectable */ }
  };
  return <button className="btn btn-ghost" type="button" onClick={copy}><Icon name={done ? "check" : "copy"} /><span className="copy-label">{done ? "Copied" : label}</span></button>;
}

/** A command or secret in a well, with a copy button. */
export function Cmd({ text, prompt = false, multi = false }: { text: string; prompt?: boolean; multi?: boolean }) {
  return (
    <div className={`cmd${multi ? " cmd-multi" : ""}`}>
      <code>{prompt && <span className="prompt">$ </span>}{text}</code>
      <CopyButton text={text} />
    </div>
  );
}

/** The API's prose with its backticked parts as code and deployment ids as links. */
export function Prose({ text, link }: { text: string; link?: (id: string) => string }) {
  return <>{text.split(/(`[^`]+`|\bdep_[0-9a-z]{26}\b)/).map((part, i) =>
    part.startsWith("`") && part.endsWith("`") ? <span className="mono" key={i}>{part.slice(1, -1)}</span>
    : link && /^dep_[0-9a-z]{26}$/.test(part) ? <Link className="mono ulink" key={i} to={link(part)}>{part}</Link>
    : part)}</>;
}

export function ProblemNote({ problem, className = "" }: { problem: Problem; className?: string }) {
  return (
    <div className={`note-bad ${className}`} role="alert">
      <Icon name="circle-alert" />
      <div><div className="note-bad-title"><Prose text={problem.message} /></div>{problem.hint && <div className="fg-2"><Prose text={problem.hint} /></div>}</div>
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return <div className="list" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <div className="list-row skel-row" key={i}><span className="skel" /></div>)}</div>;
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex=\"-1\"])";

export function Dialog({ title, lede, children, foot, onClose, onSubmit, wide = false, side = false }: {
  title: string; lede?: ReactNode; children: ReactNode; foot: ReactNode; onClose: () => void; onSubmit?: () => void; wide?: boolean; side?: boolean;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Once, on open: focus goes in, Tab and Shift+Tab stay inside, Escape closes, and focus goes back where it was.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const focusable = () => [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    (focusable().find((el) => el.matches("input, select, textarea")) ?? focusable()[0])?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { closeRef.current(); return; }
      if (e.key !== "Tab") return;
      const all = focusable();
      const first = all[0], last = all.at(-1);
      if (!first || !last) return;
      const inside = ref.current?.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); before?.focus(); };
  }, []);
  const submit = (e: FormEvent) => { e.preventDefault(); onSubmit?.(); };
  return (
    <div className={`scrim${side ? " scrim-side" : ""}`} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form ref={ref} className={`dialog${wide ? " dialog-wide" : ""}${side ? " dialog-side" : ""}`}role="dialog" aria-modal="true" aria-labelledby="dlg-title" onSubmit={submit}>
        <div className="dialog-head">
          <h2 className="dialog-title" id="dlg-title">{title}</h2>
          {lede && <p className="lede">{lede}</p>}
        </div>
        <div className="dialog-body stack-6">{children}</div>
        <div className="dialog-foot">{foot}</div>
      </form>
    </div>
  );
}

export interface MenuItem { label: string; icon?: string; onSelect: () => void; danger?: boolean; disabled?: boolean }

/** The row's "..." button and its menu. */
export function Menu({ label, items }: { label: string; items: MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLElement>("[role=menuitem]:not([disabled])")?.focus();
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  if (items.length === 0) return <span />;
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="more" type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="ellipsis" /></button>
      {open && (
        <div className="menu" role="menu">
          {items.map((it) => (
            <button key={it.label} role="menuitem" type="button" className={it.danger ? "menu-danger" : ""} disabled={it.disabled} onClick={() => { setOpen(false); it.onSelect(); }}>
              {it.icon && <Icon name={it.icon} className="icon-sm" />}{it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// A short-lived line at the bottom of the screen (a rollback done, settings saved). It outlives the screen that raised it.
let showToast: (text: string) => void = () => {};
export const toast = (text: string) => showToast(text);

export function Toasts() {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    showToast = (t) => { clearTimeout(timer); setText(t); timer = setTimeout(() => setText(null), 7000); };
    return () => { clearTimeout(timer); showToast = () => {}; };
  }, []);
  if (!text) return null;
  return <div className="toast" role="status"><Icon name="circle-check" /><span>{text}</span><button className="more" type="button" aria-label="Dismiss" onClick={() => setText(null)}><Icon name="x" /></button></div>;
}

/** The product's mark: a campfire. The favicon in index.html is the same drawing. */
export const CampfireMark = ({ className = "" }: { className?: string }) => (
  <svg className={`ws-mark ${className}`} viewBox="0 0 32 32" aria-hidden="true">
    <path d="M16 2.5c1.2 3.6 6.8 7 6.8 13.2a6.8 6.8 0 0 1-13.6 0c0-3 1.6-5.1 3.3-6.8.3 2 1.3 3.4 2.8 4-.9-3.8-.6-7.3.7-10.4z" fill="#f97316" />
    <path d="M16.3 11.5c.6 2 3.4 3.6 3.4 6.6a3.7 3.7 0 0 1-7.4 0c0-1.6.8-2.7 1.8-3.6.2 1 .7 1.7 1.5 2-.3-1.8-.1-3.5.7-5z" fill="#fcd34d" />
    <g stroke="#a16207" strokeWidth="3.4" strokeLinecap="round"><path d="M5 29l22-5.5" /><path d="M5 23.5L27 29" /></g>
  </svg>
);
