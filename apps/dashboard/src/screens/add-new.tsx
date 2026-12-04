import { useEffect, useRef, useState } from "react";
import { navigate } from "../router.tsx";
import { Icon } from "../ui.tsx";
import "../new-project.css";

/** The "Add New…" button and its menu, as Vercel's: a project from a Git repository, or an empty one. */
export function AddNewMenu({ onEmpty }: { onEmpty: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", key); };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="btn btn-primary" type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="plus" /><span>Add New…</span><Icon name="chevron-down" className="icon-sm" />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button role="menuitem" type="button" onClick={() => { setOpen(false); navigate("/new"); }}><Icon name="git-branch" className="icon-sm" />Project</button>
          <button role="menuitem" type="button" onClick={() => { setOpen(false); onEmpty(); }}><Icon name="box" className="icon-sm" />Empty Project</button>
        </div>
      )}
    </div>
  );
}
