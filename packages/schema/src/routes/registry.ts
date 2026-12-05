import * as account from "./account.ts";
import * as audit from "./audit.ts";
import * as auth from "./auth.ts";
import * as apps from "./apps.ts";
import * as backups from "./backups.ts";
import * as server from "./server.ts";
import * as sharedEnv from "./shared-env.ts";
import * as cron from "./cron.ts";
import * as deployments from "./deployments.ts";
import * as drains from "./drains.ts";
import * as protection from "./protection.ts";
import * as domains from "./domains.ts";
import * as env from "./env.ts";
import * as firewall from "./firewall.ts";
import * as flags from "./flags.ts";
import * as environments from "./environments.ts";
import * as github from "./github.ts";
import * as invites from "./invites.ts";
import { health } from "./health.ts";
import * as logs from "./logs.ts";
import * as notifications from "./notifications.ts";
import * as members from "./members.ts";
import * as projects from "./projects.ts";
import * as buckets from "./buckets.ts";
import * as services from "./services.ts";
import * as storage from "./storage.ts";
import { rollback } from "./rollback.ts";
import * as tokens from "./tokens.ts";
import * as uploads from "./uploads.ts";
import * as metrics from "./metrics.ts";
import * as insights from "./insights.ts";
import * as usage from "./usage.ts";
import * as users from "./users.ts";

// The one list of routes. The server registers each, the SDK has a method for each, openapi.ts documents each.
// Adding a route means adding it here; a test fails if a route is defined but missing.
export const routeList = [
  health,
  auth.setup,
  auth.signIn,
  auth.signInTwoFactor,
  auth.signOut,
  auth.me,
  auth.cliLoginStart,
  auth.cliLoginLookup,
  auth.cliLoginApprove,
  auth.cliLoginPoll,
  tokens.create,
  tokens.list,
  tokens.revoke,
  tokens.revokeCurrent,
  projects.create,
  projects.importRepository,
  projects.list,
  projects.get,
  projects.update,
  projects.remove,
  apps.create,
  apps.list,
  apps.get,
  apps.update,
  apps.remove,
  apps.importRepository,
  apps.sync,
  uploads.create,
  deployments.create,
  deployments.list,
  deployments.get,
  deployments.cancel,
  logs.deploymentsLogs,
  logs.deploymentsLogsStream,
  logs.appsLogs,
  logs.appsLogsStream,
  env.list,
  env.set,
  env.setMany,
  env.remove,
  sharedEnv.list,
  sharedEnv.set,
  sharedEnv.setMany,
  sharedEnv.remove,
  rollback,
  github.manifestStart,
  github.status,
  github.repositories,
  github.branches,
  github.inspect,
  github.disconnect,
  domains.list,
  domains.listAll,
  domains.add,
  domains.verify,
  domains.remove,
  environments.list,
  environments.remove,
  audit.list,
  cron.list,
  cron.create,
  cron.update,
  cron.remove,
  cron.run,
  cron.runs,
  cron.secretGet,
  cron.secretRotate,
  flags.list,
  flags.create,
  flags.get,
  flags.update,
  flags.archive,
  flags.unarchive,
  flags.environmentUpdate,
  flags.evaluate,
  flags.definitions,
  flags.tokenGet,
  flags.tokenRotate,
  services.list,
  services.create,
  services.get,
  services.update,
  services.remove,
  services.attach,
  services.detach,
  services.restart,
  services.publicAccess,
  buckets.list,
  buckets.create,
  buckets.get,
  buckets.update,
  buckets.remove,
  buckets.attach,
  buckets.detach,
  buckets.objectsList,
  buckets.objectsDownload,
  buckets.objectsUpload,
  buckets.objectsDelete,
  storage.list,
  storage.servicesCreate,
  storage.servicesGet,
  storage.servicesUpdate,
  storage.servicesDelete,
  storage.servicesAttach,
  storage.servicesDetach,
  storage.servicesRestart,
  storage.servicesPublicAccess,
  storage.servicesRestore,
  storage.bucketsCreate,
  storage.bucketsGet,
  storage.bucketsUpdate,
  storage.bucketsDelete,
  storage.bucketsAttach,
  storage.bucketsDetach,
  storage.bucketsObjectsList,
  storage.bucketsObjectsDownload,
  storage.bucketsObjectsUpload,
  storage.bucketsObjectsDelete,
  backups.list,
  backups.run,
  backups.settingsGet,
  backups.settingsUpdate,
  backups.testTarget,
  backups.get,
  backups.remove,
  backups.restore,
  server.doctor,
  notifications.list,
  notifications.create,
  notifications.update,
  notifications.remove,
  notifications.test,
  notifications.deliveries,
  notifications.serverList,
  notifications.serverCreate,
  notifications.serverUpdate,
  notifications.serverRemove,
  notifications.serverTest,
  notifications.serverDeliveries,
  notifications.smtpGet,
  notifications.smtpUpdate,
  notifications.smtpRemove,
  notifications.smtpTest,
  notifications.settingsGet,
  notifications.settingsUpdate,
  invites.create,
  invites.list,
  invites.revoke,
  invites.preview,
  invites.accept,
  members.list,
  members.set,
  members.remove,
  users.list,
  users.remove,
  users.twoFactorReset,
  account.passwordChange,
  account.sessionsList,
  account.sessionsRevokeOthers,
  usage.app,
  usage.project,
  usage.host,
  metrics.app,
  metrics.overview,
  insights.app,
  insights.overview,
  insights.set,
  drains.list,
  drains.create,
  drains.update,
  drains.remove,
  drains.test,
  protection.get,
  protection.update,
  firewall.get,
  firewall.update,
  firewall.rulesCreate,
  firewall.rulesUpdate,
  firewall.rulesDelete,
  firewall.rulesReorder,
  firewall.blocksCreate,
  firewall.blocksDelete,
  firewall.traffic,
  account.twoFactorStart,
  account.twoFactorConfirm,
  account.twoFactorDisable,
  account.twoFactorRecoveryCodes,
] as const;

export type AnyRoute = (typeof routeList)[number];
export type OperationId = AnyRoute["operationId"];

type ById = { [R in AnyRoute as R["operationId"]]: R };

// Keyed by operation id, with each route's exact type, so `routes.deploymentsGet.response` is typed.
export const routes = Object.fromEntries(routeList.map((r) => [r.operationId, r])) as ById;
