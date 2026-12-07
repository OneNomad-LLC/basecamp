import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { api, useLoad } from "./api.ts";
import { Link, Redirect, match, useLocation } from "./router.tsx";
import { SessionProvider } from "./session.tsx";
import { Shell } from "./shell.tsx";
import { ProblemNote, Toasts } from "./ui.tsx";
import "./styles.css";

// Each screen is its own chunk, fetched the first time it is opened.
const DocsHome = lazy(() => import("./screens/Docs.tsx").then((m) => ({ default: m.DocsHome })));
const DocPage = lazy(() => import("./screens/Docs.tsx").then((m) => ({ default: m.DocPage })));
const DocsApi = lazy(() => import("./screens/DocsApi.tsx").then((m) => ({ default: m.DocsApi })));
const SignIn = lazy(() => import("./screens/SignIn.tsx").then((m) => ({ default: m.SignIn })));
const Projects = lazy(() => import("./screens/Projects.tsx").then((m) => ({ default: m.Projects })));
const ProjectApps = lazy(() => import("./screens/ProjectApps.tsx").then((m) => ({ default: m.ProjectApps })));
const ProjectOverview = lazy(() => import("./screens/ProjectOverview.tsx").then((m) => ({ default: m.ProjectOverview })));
const ProjectSettings =lazy(() => import("./screens/ProjectSettings.tsx").then((m) => ({ default: m.ProjectSettings })));
const AppOverview = lazy(() => import("./screens/AppOverview.tsx").then((m) => ({ default: m.AppOverview })));
const AppLogs = lazy(() => import("./screens/AppLogs.tsx").then((m) => ({ default: m.AppLogs })));
const Observability = lazy(() => import("./screens/Observability.tsx").then((m) => ({ default: m.Observability })));
const AppObservability = lazy(() => import("./screens/Observability.tsx").then((m) => ({ default: m.AppObservability })));
const Analytics = lazy(() => import("./screens/Analytics.tsx").then((m) => ({ default: m.Analytics })));
const AppAnalytics = lazy(() => import("./screens/Analytics.tsx").then((m) => ({ default: m.AppAnalytics })));
const SpeedInsights = lazy(() => import("./screens/SpeedInsights.tsx").then((m) => ({ default: m.SpeedInsights })));
const AppSpeedInsights = lazy(() => import("./screens/SpeedInsights.tsx").then((m) => ({ default: m.AppSpeedInsights })));
const AppSettings = lazy(() => import("./screens/AppSettings.tsx").then((m) => ({ default: m.AppSettings })));
const Deployments = lazy(() => import("./screens/Deployments.tsx").then((m) => ({ default: m.Deployments })));
const DeploymentDetail = lazy(() => import("./screens/DeploymentDetail.tsx").then((m) => ({ default: m.DeploymentDetail })));
const AppVariables = lazy(() => import("./screens/AppVariables.tsx").then((m) => ({ default: m.AppVariables })));
const AppDomains = lazy(() => import("./screens/AppDomains.tsx").then((m) => ({ default: m.AppDomains })));
const AppCron = lazy(() => import("./screens/AppCron.tsx").then((m) => ({ default: m.AppCron })));
const AppPreviews = lazy(() => import("./screens/AppPreviews.tsx").then((m) => ({ default: m.AppPreviews })));
const Storage = lazy(() => import("./screens/Storage.tsx").then((m) => ({ default: m.Storage })));
const StorePage = lazy(() => import("./screens/StoreRoute.tsx").then((m) => ({ default: m.StorePage })));
const StoreRedirect = lazy(() => import("./screens/StoreRoute.tsx").then((m) => ({ default: m.StoreRedirect })));
const AccountVariables = lazy(() => import("./screens/AccountVariables.tsx").then((m) => ({ default: m.AccountVariables })));
const Dns = lazy(() => import("./screens/Dns.tsx").then((m) => ({ default: m.Dns })));
const DnsZone = lazy(() => import("./screens/DnsZone.tsx").then((m) => ({ default: m.DnsZone })));
const LogDrains = lazy(() => import("./screens/LogDrains.tsx").then((m) => ({ default: m.LogDrains })));
const AccountDomains = lazy(() => import("./screens/AccountDomains.tsx").then((m) => ({ default: m.AccountDomains })));
const AccountStorage = lazy(() => import("./screens/AccountStorage.tsx").then((m) => ({ default: m.AccountStorage })));
const AccountFlags = lazy(() => import("./screens/AccountFlags.tsx").then((m) => ({ default: m.AccountFlags })));
const FlagPage = lazy(() => import("./screens/FlagPage.tsx").then((m) => ({ default: m.FlagPage })));
const ProjectFlags = lazy(() => import("./screens/ProjectFlags.tsx").then((m) => ({ default: m.ProjectFlags })));
const ProjectFirewall = lazy(() => import("./screens/Firewall.tsx").then((m) => ({ default: m.Firewall })));
const Settings = lazy(() => import("./screens/Settings.tsx").then((m) => ({ default: m.Settings })));
const Activity = lazy(() => import("./screens/Activity.tsx").then((m) => ({ default: m.Activity })));
const Account = lazy(() => import("./screens/Account.tsx").then((m) => ({ default: m.Account })));
const ProjectMembers = lazy(() => import("./screens/ProjectMembers.tsx").then((m) => ({ default: m.ProjectMembers })));
const Tokens = lazy(() => import("./screens/Tokens.tsx").then((m) => ({ default: m.Tokens })));
const NewProject = lazy(() => import("./screens/NewProject.tsx").then((m) => ({ default: m.NewProject })));
const ImportProject = lazy(() => import("./screens/ImportProject.tsx").then((m) => ({ default: m.ImportProject })));

// The server answers these paths with index.html (spaPaths in apps/server/src/http/pages/dashboard.ts): keep the two in step.
const APP = "/projects/:project/apps/:app";

function Screen({ path }: { path: string }) {
  let m: Record<string, string> | null;
  if (path === "/") return <Projects />;
  if (path === "/variables") return <AccountVariables />;
  if (path === "/domains") return <AccountDomains />;
  if (path === "/log-drains") return <LogDrains />;
  if (path === "/dns") return <Dns />;
  if ((m = match("/dns/:zone", path))) return <DnsZone key={m.zone} zone={m.zone!} />;
  if (path === "/storage") return <AccountStorage />;
  if ((m = match("/storage/:store", path))) return <StorePage key={m.store} storeRef={m.store!} />;
  if (path === "/flags") return <AccountFlags />;
  if (path === "/observability") return <Observability />;
  if (path === "/speed-insights") return <SpeedInsights />;
  if (path === "/analytics") return <Analytics />;
  if (path === "/account/tokens") return <Tokens />;
  if (path === "/tokens") return <Redirect to={`/account/tokens${location.search}`} />; // the old address, in links people kept
  if (path === "/settings") return <Settings />;
  if (path === "/account") return <Account />;
  if (path === "/activity") return <Activity />;
  if (path === "/docs") return <DocsHome />;
  if (path === "/docs/api") return <DocsApi />;
  if ((m = match("/docs/:slug", path))) return <DocPage key={m.slug} slug={m.slug!} />;
  if (path === "/new") return <NewProject />;
  if (path === "/new/import") return <ImportProject />;
  if ((m = match("/projects/:project/activity", path))) return <Activity key={m.project} projectRef={m.project!} />;
  if ((m = match("/projects/:project", path))) return <ProjectOverview key={m.project} projectRef={m.project!} />;
  if ((m = match("/projects/:project/apps", path))) return <ProjectApps projectRef={m.project!} />;
  if ((m = match("/projects/:project/storage", path))) return <Storage projectRef={m.project!} />;
  // A project no longer has its own databases and buckets (they belong to the account): its old addresses go to the store's page.
  if ((m = match("/projects/:project/databases", path))) return <Redirect to={`/projects/${encodeURIComponent(m.project!)}/storage`} />;
  if ((m = match("/projects/:project/databases/:service", path))) return <StoreRedirect key={m.service} kind="service" name={m.service!} />;
  if ((m = match("/projects/:project/storage/:bucket", path))) return <StoreRedirect key={m.bucket} kind="bucket" name={m.bucket!} />;
  if ((m = match("/projects/:project/flags", path))) return <ProjectFlags projectRef={m.project!} />;
  if ((m = match("/projects/:project/flags/:flag", path))) return <FlagPage key={m.flag} projectRef={m.project!} flagRef={m.flag!} />;
  if ((m = match("/projects/:project/firewall", path))) return <ProjectFirewall key={m.project} projectRef={m.project!} />;
  if ((m = match("/projects/:project/settings", path))) return <ProjectSettings projectRef={m.project!} />;
  if ((m = match("/projects/:project/members", path))) return <ProjectMembers key={m.project} projectRef={m.project!} />;
  if ((m = match(APP, path))) return <AppOverview projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/deployments`, path))) return <Deployments projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/logs`, path))) return <AppLogs projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/observability`, path))) return <AppObservability projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/speed-insights`, path))) return <AppSpeedInsights projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/analytics`, path))) return <AppAnalytics projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/variables`, path))) return <AppVariables projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/domains`, path))) return <AppDomains projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/cron`, path))) return <AppCron projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/previews`, path))) return <AppPreviews projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/settings`, path))) return <AppSettings projectRef={m.project!} appRef={m.app!} />;
  if ((m = match(`${APP}/deployments/:deployment`, path))) return <DeploymentDetail key={m.deployment} projectRef={m.project!} appRef={m.app!} deploymentId={m.deployment!} tab="deployment" />;
  if ((m = match(`${APP}/deployments/:deployment/logs`, path))) return <DeploymentDetail key={m.deployment} projectRef={m.project!} appRef={m.app!} deploymentId={m.deployment!} tab="logs" />;
  return (
    <Shell nav="" title="Not found">
      <div className="first-run"><h1 className="h1">Nothing here</h1><p className="lede">There is no page at <span className="mono">{path}</span>. <Link className="link" to="/">Go to your projects</Link>.</p></div>
    </Shell>
  );
}

function SignedIn({ path }: { path: string }) {
  const me = useLoad((signal) => api.authMe({ signal }), []);
  if (!me.data) {
    return me.error ? <main className="signin"><div className="signin-card"><ProblemNote problem={me.error} /></div></main> : <div className="boot" aria-busy="true" />;
  }
  return <SessionProvider session={{ user: me.data.user, organisation: me.data.organisation }}><Screen path={path} /></SessionProvider>;
}

function Root() {
  const { path } = useLocation();
  return <><Suspense fallback={<div className="boot" aria-busy="true" />}>{path === "/login" ? <SignIn /> : <SignedIn path={path} />}</Suspense><Toasts /></>;
}

createRoot(document.getElementById("root")!).render(<StrictMode><Root /></StrictMode>);
