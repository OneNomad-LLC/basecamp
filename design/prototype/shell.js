// Prototype shell: sidebar, top bar, mock data, row renderers, state switching.
// The product name lives here only, so the placeholder is one line to change.
const BRAND = "Nomad Basecamp";
const WORKSPACE = "Tidewater";

const icon = (name, cls = "") => `<svg class="icon ${cls}" viewBox="0 0 24 24" aria-hidden="true">${window.ICONS[name] || ""}</svg>`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

/* ---------- mock data ---------- */
const PEOPLE = {
  ines: { name: "Ines Okafor", h: 25 },
  tomas: { name: "Tomás Rey", h: 205 },
};
const STATUS = { live: "Live", failed: "Failed", building: "Building", queued: "Queued", superseded: "Superseded" };

const DEPLOYS = [
  { id: "dep_9c4t2wna", msg: "Add a waitlist when a slot is full", s: "building", dur: "41s", env: "Preview", sha: "4be8a02", branch: "waitlist", when: "Just now", by: "tidewater-deploy" },
  { id: "dep_7kq2m9xv", msg: "Fix slot overlap when a booking spans midnight", s: "failed", dur: "1m 17s", env: "Production", sha: "a3f9c1e", branch: "main", when: "12m ago", by: "tidewater-deploy" },
  { id: "dep_5hw3r8tc", msg: "Show local time zone on confirmation emails", s: "live", dur: "1m 04s", env: "Production", current: true, sha: "91d0e7b", branch: "main", when: "3h ago", by: "ines" },
  { id: "dep_2nx8j4pd", msg: "Calendar import: handle recurring events that have no end date", s: "live", dur: "1m 22s", env: "Preview", sha: "6c2f5aa", branch: "calendar-import-recurring", when: "Dec 1", by: "tomas" },
  { id: "dep_8v1m6qzs", msg: "Bump Next.js to 16.2.1", s: "superseded", dur: "58s", env: "Production", sha: "e07b3d4", branch: "main", when: "Nov 30", by: "deps-updater" },
  { id: "dep_6r2k9wqe", msg: "Bump Next.js to 16.2.1", s: "live", dur: "1m 01s", env: "Preview", sha: "e07b3d4", branch: "deps/next-16.2.1", when: "Nov 30", by: "deps-updater" },
  { id: "dep_4d7y0kfe", msg: "Booking page redesign", s: "superseded", dur: "1m 31s", env: "Production", sha: "2b9c8f1", branch: "main", when: "Nov 29", by: "ines" },
  { id: "dep_1b6g3hru", msg: "Read public holidays from the region setting", s: "failed", dur: "22s", env: "Preview", sha: "7f4a6d0", branch: "holidays", when: "Nov 28", by: "tomas" },
  { id: "dep_0p3x7ncb", msg: "Merge pull request #41 from tidewater/waitlist-copy", s: "superseded", dur: "1m 02s", env: "Production", sha: "c51e9ab", branch: "main", when: "Nov 27", by: "ines" },
  { id: "dep_3m5t8vza", msg: "Remove the legacy calendar export", s: "live", dur: "55s", env: "Preview", sha: "9ae41c7", branch: "chore/remove-legacy-ics-export", when: "Nov 26", by: "ines" },
  { id: "dep_5j9w2ydl", msg: "Send reminder emails the evening before", s: "superseded", dur: "59s", env: "Production", sha: "0d8f2c6", branch: "main", when: "Nov 25", by: "tidewater-deploy" },
  { id: "dep_7c1q4hsg", msg: "Rate limit the public booking endpoint", s: "superseded", dur: "1m 08s", env: "Production", sha: "b3a71ee", branch: "main", when: "Nov 24", by: "tomas" },
  { id: "dep_2f8n6kxm", msg: "First deploy", s: "superseded", dur: "2m 09s", env: "Production", upload: true, when: "Nov 9", by: "ines" },
];

const PROJECTS = [
  { name: "Tidewater Bookings", domain: "tidewater.example", s: "failed", msg: "Fix slot overlap when a booking spans midnight", by: "tidewater-deploy", repo: "tidewater/bookings", when: "12m ago" },
  { name: "Ledgerline", domain: "ledgerline.example", s: "building", msg: "Export invoices as CSV", by: "tomas", repo: "tidewater/ledgerline", when: "Just now" },
  { name: "Marginalia Reading Club, staging and production", domain: "marginalia.example", s: "live", msg: "Paginate the members list", by: "ci-preview-builder", repo: "ines-okafor/marginalia", when: "5h ago" },
  { name: "booking-widget", domain: "widget.tidewater.example", s: "live", msg: "Lazy-load the calendar grid", by: "deps-updater", repo: "tidewater/booking-widget", when: "Nov 30" },
  { name: "Hale & Okafor client portal", domain: "portal.haleokafor.example", s: "live", msg: "Update the retainer agreement template", by: "ines", repo: "haleokafor/portal", when: "Nov 26" },
  { name: "status", domain: "status.tidewater.example", s: "live", msg: "First deploy", by: "ines", upload: true, when: "Nov 9" },
];

const BRANCHES = [
  { branch: "waitlist", s: "building", id: "dep_9c4t2wna", pr: 44, by: "tidewater-deploy", when: "Just now" },
  { branch: "calendar-import-recurring", s: "live", id: "dep_2nx8j4pd", pr: 42, by: "tomas", when: "Dec 1" },
  { branch: "deps/next-16.2.1", s: "live", id: "dep_6r2k9wqe", pr: 40, by: "deps-updater", when: "Nov 30" },
  { branch: "holidays", s: "failed", id: "dep_1b6g3hru", pr: 39, by: "tomas", when: "Nov 28" },
  { branch: "chore/remove-legacy-ics-export", s: "live", id: "dep_3m5t8vza", pr: 37, by: "ines", when: "Nov 26" },
];

const TOKENS = [
  { name: "tidewater-deploy-laptop", meta: "Created just now · Tidewater Bookings", scopes: ["Deploy", "Read logs", "Roll back"], used: "Never", fresh: true },
  { name: "tidewater-deploy", meta: "Created Nov 12 · Tidewater Bookings", scopes: ["Deploy", "Read logs", "Roll back"], used: "12m ago" },
  { name: "deps-updater", meta: "Created Oct 3 · All projects", scopes: ["Deploy", "Read logs"], used: "Nov 30" },
  { name: "ops-cleanup", meta: "Created Nov 20 · Ledgerline", scopes: ["Deploy", "Read logs", "Roll back"], warn: "Delete apps and data", used: "Never" },
  { name: "ci-preview-builder", meta: "Created Sep 18 · Marginalia Reading Club, staging and production", scopes: ["Deploy"], used: "5h ago" },
];

const ACTIVITY = [
  { by: "tidewater-deploy", text: "Add a waitlist when a slot is full", env: "Preview", pr: 44, s: "building", id: "dep_9c4t2wna" },
  { by: "tidewater-deploy", text: "Fix slot overlap when a booking spans midnight", env: "Production", s: "failed", id: "dep_7kq2m9xv" },
  { by: "tomas", text: "Export invoices as CSV", env: "Preview", pr: 18, s: "building", id: "dep_4s8d1mpv" },
  { by: "ines", text: "Show local time zone on confirmation emails", env: "Production", s: "live", id: "dep_5hw3r8tc" },
  { by: "ci-preview-builder", text: "Paginate the members list", env: "Preview", pr: 71, s: "live", id: "dep_8g2b5zrn" },
];

/* ---------- small renderers ---------- */
function actorMark(id) {
  const p = PEOPLE[id];
  return p
    ? `<span class="avatar" style="--h:${p.h}" role="img" aria-label="${esc(p.name)}"></span>`
    : `<span class="agent" role="img" aria-label="Agent token ${esc(id)}">${icon("sparkle", "icon-xs")}</span>`;
}
function actor(id) {
  const p = PEOPLE[id];
  return `<span class="actor">${actorMark(id)}${p ? `<span class="truncate">${esc(p.name)}</span>` : `<span class="mono truncate">${esc(id)}</span>`}</span>`;
}
const status = (s, label) => `<span class="status" data-s="${s}"><span class="dot"></span>${label || STATUS[s]}</span>`;
function envPill(env, current) {
  return env === "Production"
    ? `<span class="pill${current ? " pill-current" : ""}">${icon("circle-arrow-up", "icon-sm")}Production</span>`
    : `<span class="pill">${icon("eye", "icon-sm")}Preview</span>`;
}
const depHref = (d) => `deployment.html?state=${d.s === "failed" ? "failed" : d.s === "building" ? "building" : "live"}`;

function depRow(d) {
  const ref = d.upload
    ? `<div data-c="sha" class="gitref fg-2">${icon("terminal", "icon-sm")}<span>Folder</span></div><div data-c="branch" class="gitref fg-2"><span class="truncate">Uploaded with camp deploy</span></div>`
    : `<div data-c="sha" class="gitref">${icon("git-commit-horizontal", "icon-sm")}<span class="mono">${d.sha}</span></div><div data-c="branch" class="gitref">${icon("git-branch", "icon-sm")}<span class="mono truncate">${esc(d.branch)}</span></div>`;
  return `<div class="list-row dep-row">
    <div data-c="msg" class="truncate"><a class="row-title truncate" style="display:block" href="${depHref(d)}">${esc(d.msg)}</a></div>
    <div data-c="status" class="actor">${status(d.s)}<span class="fg-2 num">${d.dur}</span></div>
    <div data-c="env">${envPill(d.env, d.current)}</div>
    ${ref}
    <div data-c="when"><span class="fg-2 nowrap">${d.when}</span>${actorMark(d.by)}</div>
    <div data-c="more"><button class="more" type="button" aria-label="Actions for ${d.id}">${icon("ellipsis")}</button></div>
  </div>`;
}

function projCard(p) {
  const ring = { live: "check", failed: "x", building: "loader-circle" }[p.s];
  const src = p.upload ? "Deployed from a folder" : esc(p.repo);
  return `<div class="proj">
    <div class="proj-top"><span class="tile" aria-hidden="true">${esc(p.name[0].toUpperCase())}</span>
      <div class="two-line"><a class="proj-name truncate stretched" href="app.html">${esc(p.name)}</a><span class="fg-2 truncate" style="font-size:var(--text-sm)">${p.domain}</span></div>
      <span class="ring" data-s="${p.s}" role="img" aria-label="${STATUS[p.s]}">${icon(ring, "icon-sm")}</span></div>
    <div class="proj-meta">
      <div class="proj-line">${icon(p.upload ? "terminal" : "git-commit-horizontal", "icon-sm")}<span class="truncate" style="font-weight:var(--weight-medium)">${esc(p.msg)}</span></div>
      <div class="proj-line fg-2">${actorMark(p.by)}<span class="truncate">${src} · ${p.when}</span></div>
    </div></div>`;
}

function branchRow(b) {
  return `<div class="list-row branch-row">
    <div class="gitref">${icon("git-branch", "icon-sm")}<a class="mono truncate row-title" style="font-weight:var(--weight-regular)" href="deployment.html?state=${b.s === "failed" ? "failed" : b.s === "building" ? "building" : "live"}">${esc(b.branch)}</a></div>
    <div data-c="pills" class="pills">${envPill("Preview")}<span class="pill" data-s="${b.s}"><span class="dot"></span><span class="mono" style="font-size:0.6875rem">${b.id}</span></span><span class="pill">${icon("git-pull-request", "icon-sm")}#${b.pr}</span></div>
    <div data-c="actor">${actor(b.by)}</div>
    <div data-c="when" class="fg-2 nowrap">${b.when}</div>
    <div><button class="more" type="button" aria-label="Actions for ${esc(b.branch)}">${icon("ellipsis")}</button></div>
  </div>`;
}

function tokenRow(t, i) {
  const pills = t.scopes.map((s) => `<span class="pill">${s}</span>`).join("") + (t.warn ? `<span class="pill pill-warn">${t.warn}</span>` : "");
  return `<div class="list-row token-row"${t.fresh ? ' data-when="created"' : ""}>
    <div data-c="check"><input class="check" type="checkbox" aria-label="Select ${t.name}"></div>
    <div class="actor"><span class="agent" aria-hidden="true">${icon("sparkle", "icon-xs")}</span><div class="two-line"><span class="mono truncate" style="font-weight:var(--weight-medium)">${t.name}</span><span class="fg-2 truncate" style="font-size:var(--text-sm)">${esc(t.meta)}</span></div></div>
    <div data-c="scopes" class="pills">${pills}</div>
    <div data-c="used" class="fg-2 nowrap">${t.used}</div>
    <div><button class="more" type="button" aria-label="Actions for ${t.name}">${icon("ellipsis")}</button></div>
  </div>`;
}

function activityRow(a) {
  return `<div class="mini-row">
    ${actorMark(a.by)}
    <div class="grow two-line" style="gap:var(--space-1)"><a class="truncate stretched" style="font-weight:var(--weight-medium);line-height:24px" href="deployment.html?state=${a.s === "failed" ? "failed" : a.s === "building" ? "building" : "live"}">${esc(a.text)}</a>
      <span class="pills">${envPill(a.env)}${a.pr ? `<span class="pill">${icon("git-pull-request", "icon-sm")}#${a.pr}</span>` : ""}<span class="pill" data-s="${a.s}"><span class="dot"></span>${STATUS[a.s]}</span></span></div></div>`;
}

function spark(values) {
  const max = Math.max(...values), min = Math.min(...values), span = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1) * 100).toFixed(1)},${(28 - (v - min) / span * 24).toFixed(1)}`);
  return `<svg class="spark" viewBox="0 0 100 32" preserveAspectRatio="none" role="img" aria-label="Trend over the last hour"><path d="M${pts.join("L")}"/></svg>`;
}

const RENDER = {
  deployments: (el) => DEPLOYS.slice(0, +el.dataset.limit || 99).map(depRow).join(""),
  projects: () => PROJECTS.map(projCard).join(""),
  branches: () => BRANCHES.map(branchRow).join(""),
  tokens: () => TOKENS.map(tokenRow).join(""),
  activity: () => ACTIVITY.map(activityRow).join(""),
  spark: (el) => spark(el.dataset.values.split(",").map(Number)),
  actor: (el) => actor(el.dataset.id),
  status: (el) => status(el.dataset.s, el.dataset.label),
};

/* ---------- shell ---------- */
const NAV = {
  global: [["Projects", "layout-grid", "projects.html"], ["Activity", "activity", "#activity"], 0,
    ["Tokens", "key-round", "tokens.html"], ["Members", "users", "#members"], 0,
    ["Server", "server", "#server"], ["Backups", "database-backup", "#backups"], ["Settings", "settings", "#settings"]],
  app: [["Overview", "house", "app.html"], ["Deployments", "box", "deployments.html"], ["Logs", "scroll-text", "#logs"], 0,
    ["Environment Variables", "braces", "#environment", "12"], ["Domains", "globe", "#domains"], ["Cron", "clock", "#cron"], 0,
    ["Storage", "hard-drive", "#storage"], ["Databases", "database", "#databases"], 0,
    ["Activity", "activity", "#activity"], ["Settings", "settings", "#settings"]],
};

function buildShell() {
  const body = document.body;
  const level = body.dataset.level || "global";
  const current = body.dataset.nav;
  const nav = NAV[level].map((n) => n === 0 ? "<hr>" :
    `<a href="${n[2]}"${n[0] === current ? ' aria-current="page"' : ""}>${icon(n[1])}<span>${n[0]}</span>${n[3] ? `<span class="badge badge-neutral">${n[3]}</span>` : ""}</a>`).join("");
  const scope = level === "app"
    ? `<span class="tile tile-sm" aria-hidden="true">T</span><span class="truncate">Tidewater Bookings</span><span class="scope-sep" aria-hidden="true"></span><span>web</span>`
    : `<span>All Projects</span>`;
  const crumbs = (body.dataset.crumbs || "").split(";").filter(Boolean).map((c) => c.split("|"));
  const title = crumbs.length
    ? crumbs.map(([l, h], i) => i === crumbs.length - 1
        ? `<span class="${l.startsWith("dep_") ? "mono" : ""}">${l}</span>`
        : `<a class="crumb" href="${h}">${l}</a><span class="sep" aria-hidden="true"></span>`).join("")
    : `<span>${body.dataset.title || ""}</span>`;
  const subtabs = (body.dataset.subtabs || "").split(";").filter(Boolean)
    .map((t, i) => `<a href="#${t.toLowerCase()}"${i === 0 ? ' aria-current="page"' : ""}>${t}</a>`).join("");

  const main = document.querySelector("main");
  const app = document.createElement("div");
  app.className = "app";
  app.innerHTML = `
    <aside class="side" aria-label="Main">
      <button class="ws" type="button" aria-label="Switch workspace, current: ${WORKSPACE}"><span class="ws-mark"></span><span class="ws-name">${WORKSPACE}</span>${icon("chevrons-up-down", "icon-sm")}</button>
      <button class="find" type="button">${icon("search")}<span>Find</span><span class="kbd" aria-hidden="true">F</span></button>
      <nav class="nav" aria-label="Sections">${level === "app" ? `<a href="projects.html">${icon("arrow-left")}<span>All Projects</span></a><hr>` : ""}${nav}</nav>
      <div class="side-foot"><span class="avatar" style="--h:${PEOPLE.ines.h}" aria-hidden="true"></span><span class="who truncate">Ines Okafor</span>
        <button class="btn btn-ghost btn-icon" type="button" aria-label="Notifications">${icon("bell")}</button></div>
    </aside>
    <div class="main">
      <header class="top">
        <div class="top-left">
          <button class="btn btn-ghost btn-icon menu-btn" type="button" aria-label="Open menu" data-menu>${icon("menu")}</button>
          <button class="scope" type="button" aria-label="Switch project">${scope}${icon("chevrons-up-down", "icon-sm")}</button>
        </div>
        <div class="top-title">${title}</div>
        <div class="top-actions"><button class="btn btn-ghost" type="button" aria-label="Create new">${icon("plus")}<span>Create New</span></button></div>
      </header>
      ${subtabs ? `<nav class="subtabs" aria-label="Deployment sections">${subtabs}</nav>` : ""}
    </div>`;
  body.prepend(app);
  app.querySelector(".main").append(main);
  document.title = `${document.title} · ${BRAND}`;

  app.addEventListener("click", (e) => {
    if (e.target.closest("[data-menu]")) body.classList.toggle("nav-open");
    else if (!e.target.closest(".side")) body.classList.remove("nav-open");
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") body.classList.remove("nav-open"); });
}

function fill() {
  document.querySelectorAll("[data-icon]").forEach((el) => {
    el.insertAdjacentHTML(el.dataset.iconEnd === undefined ? "afterbegin" : "beforeend", icon(el.dataset.icon, el.dataset.iconClass || ""));
  });
  document.querySelectorAll("[data-render]").forEach((el) => { el.innerHTML = RENDER[el.dataset.render](el); });
}

function applyState() {
  const body = document.body;
  const states = (body.dataset.states || "").split(",").filter(Boolean);
  const state = new URLSearchParams(location.search).get("state") || states[0] || "default";
  body.dataset.state = state;
  document.querySelectorAll("[data-when]").forEach((el) => { el.hidden = !el.dataset.when.split(" ").includes(state); });
  return { states, state };
}

function reviewBar({ states, state }) {
  const page = location.pathname.split("/").pop();
  const screens = [["Projects", "projects.html"], ["App", "app.html"], ["Deployments", "deployments.html"], ["Deployment", "deployment.html"], ["Tokens", "tokens.html"]];
  const screenLinks = screens.map(([l, h]) => `<a href="${h}"${h === page ? ' aria-current="page"' : ""}>${l}</a>`).join("");
  const stateLinks = states.length > 1
    ? `<span>State</span>` + states.map((s) => `<a href="?state=${s}"${s === state ? ' aria-current="true"' : ""}>${s}</a>`).join("")
    : "";
  const bar = document.createElement("aside");
  bar.className = "review";
  bar.setAttribute("aria-label", "Prototype review controls");
  bar.innerHTML = `<span>Screen</span>${screenLinks}${stateLinks}<span>Theme</span>
    <button type="button" data-theme-set="light">Light</button><button type="button" data-theme-set="dark">Dark</button>`;
  document.body.append(bar);
  const sync = () => {
    const now = document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    bar.querySelectorAll("[data-theme-set]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themeSet === now)));
  };
  bar.addEventListener("click", (e) => {
    const t = e.target.closest("[data-theme-set]");
    if (!t) return;
    document.documentElement.dataset.theme = t.dataset.themeSet;
    try { localStorage.setItem("proto-theme", t.dataset.themeSet); } catch {}
    sync();
  });
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  sync();
}

function behaviours() {
  document.addEventListener("click", async (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      const text = document.querySelector(copy.dataset.copy)?.textContent.trim() ?? "";
      try { await navigator.clipboard.writeText(text); } catch {}
      const label = copy.querySelector(".copy-label");
      if (label) { label.textContent = "Copied"; setTimeout(() => { label.textContent = "Copy"; }, 1500); }
      return;
    }
    const head = e.target.closest(".step-head");
    if (head) {
      const step = head.closest(".step");
      const open = step.toggleAttribute("data-open");
      head.setAttribute("aria-expanded", String(open));
      step.querySelectorAll(".step-panel").forEach((p) => { p.hidden = !open; });
      return;
    }
    const seg = e.target.closest(".seg button");
    if (seg) seg.parentElement.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === seg)));
  });
  document.querySelectorAll(".step").forEach((step) => {
    const open = step.hasAttribute("data-open");
    step.querySelector(".step-head")?.setAttribute("aria-expanded", String(open));
    step.querySelectorAll(".step-panel").forEach((p) => { p.hidden = !open; });
  });
}

try { localStorage.removeItem("proto-tone"); } catch {}
try {
  const saved = localStorage.getItem("proto-theme");
  if (saved && !document.documentElement.dataset.theme) document.documentElement.dataset.theme = saved;
} catch {}

buildShell();
fill();
reviewBar(applyState());
behaviours();
