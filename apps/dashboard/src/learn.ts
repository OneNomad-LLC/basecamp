// Where each dashboard screen's "Learn more" link goes: a guide (its slug under /docs) and the heading that explains the screen.
// No React here, so docs-links.test.ts can check every entry against the bundled guides.

export const learn = {
  gettingStarted: ["getting-started", "3-deploy-a-first-app"],
  projects: ["projects-and-apps", "projects"],
  apps: ["projects-and-apps", "apps"],
  domains: ["domains", "add-a-domain"],
  dns: ["dns", "connect-a-provider"],
  dnsRecords: ["dns", "edit-records"],
  firewall: ["firewall", "what-runs-in-this-order"],
  variables: ["environment-variables", "set-a-variable"],
  sharedVariables: ["environment-variables", "shared-variables"],
  databases: ["databases", "create-a-database"],
  storage: ["storage", "create-a-bucket"],
  cron: ["cron", "add-a-job"],
  backups: ["backups", "schedule-and-retention"],
  members: ["members-and-access", "invite-someone"],
  tokens: ["members-and-access", "access-tokens"],
  notifications: ["notifications", "add-a-channel"],
  rollouts: ["rolling-releases", "stages"],
  protection: ["deployment-protection", "what-is-protected"],
  analytics: ["web-analytics", "turn-it-on"],
  speedInsights: ["speed-insights", "turn-it-on"],
  logDrains: ["log-drains", "where-it-sends"],
  flags: ["flags", "make-a-flag"],
  github: ["github", "how-it-works"],
} as const satisfies Record<string, readonly [slug: string, anchor: string]>;

export type LearnTopic = keyof typeof learn;

export const learnPath = (topic: LearnTopic): string => `/docs/${learn[topic][0]}#${learn[topic][1]}`;
