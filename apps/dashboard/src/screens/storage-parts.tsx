import { useEffect, useMemo, useState } from "react";
import { bucketPublicWarning } from "@onenomad/schema/entities/bucket";
import type { ProjectListItem } from "@onenomad/schema/entities/project";
import { serviceLimits } from "@onenomad/schema/entities/service";
import type { StorageList } from "@onenomad/schema/entities/storage";
import { api, problemOf, useLoad, type Problem } from "../api.ts";
import { connectionName, defaultPrefix, kindInfo, memory, validPrefix, type StoreType } from "../data.ts";
import { navigate } from "../router.tsx";
import { Dialog, Icon, ProblemNote, toast } from "../ui.tsx";
import { ActionDialog } from "./data-parts.tsx";
import garageLogo from "../logos/garage.svg";
import postgresLogo from "../logos/postgres.svg";
import valkeyLogo from "../logos/valkey.svg";

// What the account's Storage page and the project's Storage tab share: how a store is named and addressed, the "Create Storage" side panel (pick a type, then
// its details) and the "Connect Project" dialog (a project and an app, the environments, the variable prefix, whether the values are secrets).

/** A database or a bucket, by what a list row and a dialog need of it. */
export interface Store { type: StoreType; id: string; name: string; status: string }

export const storePath = (id: string): string => `/storage/${encodeURIComponent(id)}`;

export const typeLabel = (type: StoreType, version?: string): string => (type === "bucket" ? "Bucket" : type === "postgres" ? `Postgres${version ? ` ${version}` : ""}` : type === "redis" ? `Valkey${version ? ` ${version}` : ""}` : type);

/** Every store of a list, databases first, as the rows and the pickers show them. */
export function storesOf(list: StorageList): Store[] {
  return [
    ...list.services.map((s): Store => ({ type: s.kind, id: s.id, name: s.name, status: s.status })),
    ...list.buckets.map((b): Store => ({ type: "bucket", id: b.id, name: b.name, status: b.status })),
  ];
}

// The official marks of what runs each store (buckets are Garage), cleaned from each project's own logo file: wiki.postgresql.org
// (PostgreSQL_logo.3colors.svg), valkey-io/valkey-website (static/img/valkey-horizontal.svg, the mark only) and Deuxfleurs/garage
// (doc/logo/garage.svg, the mark only).
const types: { type: StoreType; title: string; text: string; logo: string }[] = [
  { type: "postgres", title: "Postgres", text: "Postgres database", logo: postgresLogo },
  { type: "redis", title: "Valkey", text: "Redis-compatible key-value store", logo: valkeyLogo },
  { type: "bucket", title: "Bucket", text: "S3-compatible object storage, like Vercel Blob", logo: garageLogo },
];

/** "Create Storage": the side panel. First "Browse Storage" (which type), then that type's details, then the new store is handed to `onCreated`. */
export function CreateStoragePanel({ onClose, onCreated }: { onClose: () => void; onCreated: (store: Store) => void }) {
  const [type, setType] = useState<StoreType>("postgres");
  const [step, setStep] = useState<"browse" | "details">("browse");
  const [name, setName] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [version, setVersion] = useState(kindInfo("postgres").defaultVersion);
  const [mem, setMem] = useState(String(kindInfo("postgres").defaultMemoryMb));
  const [vector, setVector] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem>();
  const mb = Number(mem);
  const memoryOk = Number.isInteger(mb) && mb >= serviceLimits.memoryMinMb && mb <= serviceLimits.memoryMaxMb;
  const bucketNameOk = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) && name.length <= 40;
  const canCreate = type === "bucket" ? bucketNameOk : !!name.trim() && (type === "redis" || memoryOk);

  const create = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      if (type === "bucket") {
        const b = await api.storageBucketsCreate({ body: { name, public: isPublic } });
        onCreated({ type, id: b.id, name: b.name, status: b.status });
      } else {
        const s = await api.storageServicesCreate({ body: type === "postgres" ? { kind: "postgres", name: name.trim(), version, memoryMb: mb, ...(vector && { extensions: ["vector" as const] }) } : { kind: "redis", name: name.trim() } });
        onCreated({ type, id: s.id, name: s.name, status: s.status });
      }
    } catch (e) { setProblem(problemOf(e)); setBusy(false); }
  };

  if (step === "browse") {
    return (
      <Dialog side title="Browse Storage" lede="Create databases and stores that you can connect to your projects." onClose={onClose} onSubmit={() => setStep("details")}
        foot={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn btn-primary" type="submit">Continue</button></>}>
        <div className="pick-list" role="radiogroup" aria-label="Storage type">
          {types.map((t) => (
            <label className="pick-card" key={t.type}>
              <span className="tile" aria-hidden="true"><img className="tile-logo" src={t.logo} alt="" /></span>
              <span className="pick-text"><span className="pick-title">{t.title}</span><span className="help">{t.text}</span></span>
              <input className="radio" type="radio" name="storage-type" value={t.type} checked={type === t.type} onChange={() => { setType(t.type); setVersion(kindInfo(t.type).defaultVersion); setMem(String(kindInfo(t.type).defaultMemoryMb)); }} />
            </label>
          ))}
        </div>
      </Dialog>
    );
  }

  const title = type === "bucket" ? "Create Bucket" : type === "postgres" ? "Create Postgres Database" : "Create Valkey Store";
  return (
    <Dialog side title={title} onClose={onClose} onSubmit={() => { if (canCreate && !busy) void create(); }}
      foot={<><button className="btn" type="button" onClick={() => setStep("browse")} disabled={busy}>Go Back</button><button className="btn btn-primary" type="submit" disabled={!canCreate || busy}>{busy ? "Creating…" : "Create"}</button></>}>
      <div className="field">
        <label className="label" htmlFor="store-name">Store Name</label>
        <input className="input" id="store-name" autoComplete="off" spellCheck={false} maxLength={type === "bucket" ? 40 : 100} placeholder={type === "bucket" ? "uploads" : type === "redis" ? "cache" : "main"} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={(type === "bucket" && !!name && !bucketNameOk) || undefined} />
        <span className={type === "bucket" && name && !bucketNameOk ? "field-error" : "help"}>
          {type === "bucket" ? "Lowercase letters, digits and dashes. Unique in your account." : "Unique in your account. Apps reach it on the private network by this name, made into a slug."}
        </span>
      </div>
      {type === "bucket" && (
        <fieldset className="field" style={{ border: 0, padding: 0 }}>
          <legend className="label">Access</legend>
          <div className="pick-list" role="radiogroup">
            <label className="pick-card"><span className="pick-text"><span className="pick-title">Private (Recommended)</span><span className="help">Objects require a token to read. Use this for sensitive data.</span></span>
              <input className="radio" type="radio" name="bucket-access" checked={!isPublic} onChange={() => setPublic(false)} /></label>
            <label className="pick-card"><span className="pick-text"><span className="pick-title">Public</span><span className="help">Use this for assets like images and documents. Anyone with the URL can access them.</span></span>
              <input className="radio" type="radio" name="bucket-access" checked={isPublic} onChange={() => setPublic(true)} /></label>
          </div>
          {isPublic && <span className="help">{bucketPublicWarning}</span>}
        </fieldset>
      )}
      {type === "postgres" && (
        <div className="field-grid">
          <div className="field">
            <label className="label" htmlFor="store-version">Version</label>
            <div className="select select-block"><select id="store-version" value={version} onChange={(e) => setVersion(e.target.value)}>{kindInfo("postgres").versions.map((v) => <option key={v} value={v}>{v}</option>)}</select></div>
          </div>
          <div className="field">
            <label className="label" htmlFor="store-memory">Memory (MiB)</label>
            <input className="input mono input-num" id="store-memory" inputMode="numeric" value={mem} onChange={(e) => setMem(e.target.value.replace(/\D/g, ""))} aria-invalid={!memoryOk || undefined} />
            <span className={memoryOk ? "help" : "field-error"}>{serviceLimits.memoryMinMb} to {serviceLimits.memoryMaxMb} MiB. {memoryOk ? `That is ${memory(mb)}.` : ""}</span>
          </div>
        </div>
      )}
      {type === "postgres" && (
        <label className="choice"><input className="check" type="checkbox" checked={vector} onChange={(e) => setVector(e.target.checked)} /><span className="choice-text"><span className="choice-title">pgvector</span><span className="help">Runs the pgvector image with the <span className="mono">vector</span> extension ready, for embeddings and similarity search. It can only be chosen now, not added or removed later.</span></span></label>
      )}
      {type === "redis" && <span className="help">Valkey 9, the open-source fork of Redis, which speaks the same protocol. It is kept on disk and is not backed up.</span>}
      {problem && <ProblemNote problem={problem} />}
    </Dialog>
  );
}

/**
 * "Connect a Project to <store>". With `store` fixed (a row, or the store just made) the person picks a project and an app; with `project` fixed (a project's Storage tab)
 * they pick the store, and the app. The prefix starts as the type's own default, so a plain connect injects what it always has.
 */
export function ConnectProjectDialog({ store, project, stores, onClose, onDone }: { store?: Store; project?: string; stores?: Store[]; onClose: () => void; onDone: () => void }) {
  const projects = useLoad<ProjectListItem[]>(async (signal) => (await api.projectsList({ query: { limit: 100 }, signal })).items, []);
  const [pickedStore, setPickedStore] = useState(store?.id ?? "");
  const [chosen, setChosen] = useState(project ?? "");
  const [find, setFind] = useState("");
  const [appId, setAppId] = useState("");
  const [production, setProduction] = useState(true);
  const [preview, setPreview] = useState(true);
  const target = store ?? stores?.find((s) => s.id === pickedStore);
  const [prefix, setPrefix] = useState(defaultPrefix(target?.type ?? "postgres"));
  const [touched, setTouched] = useState(false);
  const [sensitive, setSensitive] = useState(true);
  // A prefix the person did not type follows the store's type.
  useEffect(() => { if (!touched && target) setPrefix(defaultPrefix(target.type)); }, [target?.type, touched]);

  const list = projects.data ?? [];
  const shown = useMemo(() => list.filter((p) => !find.trim() || `${p.name} ${p.slug}`.toLowerCase().includes(find.trim().toLowerCase())), [list, find]);
  const apps = list.find((p) => p.slug === chosen)?.apps ?? [];
  // One app is the answer; several ask which.
  useEffect(() => { setAppId(apps.length === 1 ? apps[0]!.id : apps.some((a) => a.id === appId) ? appId : ""); }, [chosen, projects.data]);
  const bad = !validPrefix(prefix);
  const canSubmit = !!target && !!chosen && !!appId && (production || preview) && !bad;
  const suffix = target?.type === "bucket" ? "_ENDPOINT, _BUCKET…" : "_URL";

  const run = async () => {
    if (!target) return;
    const environments = [...(production ? ["production" as const] : []), ...(preview ? ["preview" as const] : [])];
    const name = connectionName(target.type, prefix);
    if (target.type === "bucket") await api.storageBucketsAttach({ params: { bucket: target.id }, body: { app: appId, environments, sensitive, ...(name as { prefix: string } | null) } });
    else await api.storageServicesAttach({ params: { service: target.id }, body: { app: appId, environments, sensitive, ...(name as { variable: string } | null) } });
    toast(`${target.name} is connected to ${apps.find((a) => a.id === appId)?.name ?? "the app"}. It reaches the app with its next deploy.`);
    onDone();
  };

  return (
    <ActionDialog title={target ? `Connect a Project to ${target.name}` : "Connect Storage"} submit="Connect Project" busyLabel="Connecting…" onClose={onClose} canSubmit={canSubmit} run={run}
      lede="The app gets the connection as variables from its next deploy. You need the developer role on the app's project.">
      {projects.error && <ProblemNote problem={projects.error} />}
      {!store && (
        <div className="field">
          <label className="label" htmlFor="connect-store">Store</label>
          <div className="select select-block"><select id="connect-store" value={pickedStore} onChange={(e) => { setPickedStore(e.target.value); setTouched(false); }}>
            <option value="">{stores?.length ? "Choose a store" : "There is no storage yet"}</option>
            {stores?.map((s) => <option key={s.id} value={s.id}>{s.name} ({typeLabel(s.type)})</option>)}
          </select></div>
        </div>
      )}
      {!project && (
        <div className="field">
          <label className="label" htmlFor="connect-find">Project</label>
          <div className="search"><Icon name="search" /><input className="input" id="connect-find" type="search" autoComplete="off" placeholder="Search projects" value={find} onChange={(e) => setFind(e.target.value)} /></div>
          <div className="pick-scroll" role="radiogroup" aria-label="Project">
            {shown.length === 0 && <div className="pick-card fg-2">{projects.data ? "No project matches." : "Loading…"}</div>}
            {shown.map((p) => (
              <label className="pick-card" key={p.id}>
                <span className="pick-text"><span className="pick-title">{p.name}</span><span className="help">{p.apps.length} {p.apps.length === 1 ? "app" : "apps"}</span></span>
                <input className="radio" type="radio" name="connect-project" checked={chosen === p.slug} onChange={() => setChosen(p.slug)} />
              </label>
            ))}
          </div>
        </div>
      )}
      {chosen && (
        <div className="field">
          <label className="label" htmlFor="connect-app">App</label>
          <div className="select select-block"><select id="connect-app" value={appId} disabled={apps.length <= 1} onChange={(e) => setAppId(e.target.value)}>
            <option value="">{apps.length === 0 ? "This project has no apps yet" : "Which app?"}</option>
            {apps.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></div>
          {apps.length > 1 && !appId && <span className="help">This project has several apps. Choose the one that uses it.</span>}
        </div>
      )}
      <fieldset className="field" style={{ border: 0, padding: 0 }}>
        <legend className="label">Environments</legend>
        <div className="row gap-4">
          <label className="row gap-2"><input className="check" type="checkbox" checked={production} onChange={(e) => setProduction(e.target.checked)} />Production</label>
          <label className="row gap-2"><input className="check" type="checkbox" checked={preview} onChange={(e) => setPreview(e.target.checked)} />Preview</label>
        </div>
        {!production && !preview && <span className="field-error">Choose at least one environment.</span>}
      </fieldset>
      <div className="field">
        <label className="label" htmlFor="connect-prefix">Custom Environment Variable Prefix</label>
        <div className="affix">
          <input className="input mono" id="connect-prefix" autoComplete="off" spellCheck={false} value={prefix} onChange={(e) => { setTouched(true); setPrefix(e.target.value.toUpperCase()); }} aria-invalid={bad || undefined} />
          <span className="suffix mono" aria-hidden="true">{suffix}</span>
        </div>
        <span className={bad ? "field-error" : "help"}>{bad ? "Capital letters, digits and single underscores, starting with a letter." : <>For example <span className="mono">STORAGE{target?.type === "bucket" ? "_ENDPOINT" : "_URL"}</span>, or <span className="mono">{defaultPrefix(target?.type ?? "postgres")}{target?.type === "bucket" ? "_ENDPOINT" : "_URL"}</span>, which is the default.</>}</span>
      </div>
      <label className="choice-row card" htmlFor="connect-sensitive">
        <span className="choice-text"><span className="choice-title">Sensitive</span><span className="help">The values are secrets: they are not shown again in the dashboard or the API.</span></span>
        <input className="switch" id="connect-sensitive" type="checkbox" role="switch" checked={sensitive} onChange={(e) => setSensitive(e.target.checked)} />
      </label>
    </ActionDialog>
  );
}

/** Go to a store's page. */
export const openStore = (id: string): void => navigate(storePath(id));
