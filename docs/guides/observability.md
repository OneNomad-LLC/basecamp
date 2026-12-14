# Observability

How to see what an app and the server are doing: **logs** (what they print), **usage** (CPU, memory, disk), **metrics** (requests, errors, how long they took), and the **audit log** (who changed what). Everything here is stored on your own server and shown by it. Nothing is sent anywhere unless you set up a [log drain](log-drains.md).

| You want to know | Look at | Command | MCP tool |
|---|---|---|---|
| Why a deploy failed | the deployment's build log | `camp logs --deployment <id>` | `get_build_logs` |
| What the live app prints | the app's runtime log | `camp logs <app>` | `get_app_logs` |
| Is an app short of CPU or memory | usage | `camp usage` | `get_app_usage`, `get_project_usage` |
| Is the server itself short of CPU, memory or disk | the server's usage and the doctor | `camp server doctor` | `get_host_usage`, `server_doctor` |
| How many requests, how many errors, how slow | metrics | `camp metrics` | `get_app_metrics`, `get_account_metrics` |
| Whether a site has been down, when and for how long | uptime | | `get_uptime` |
| How fast pages feel to real visitors | [Speed Insights](speed-insights.md) | `camp insights` | `get_app_insights` |
| How many visitors | [Web Analytics](web-analytics.md) | `camp analytics` | `get_app_analytics` |
| Who changed something | the audit log | `camp audit` | `list_audit_events` |
| To be told when something breaks | [Notifications](notifications.md) | `camp notify channels list` | `add_notification_channel` |

In the dashboard: an app's **Overview** (usage), **Logs**, **Observability** (requests) and **Deployments**; the account's **Observability** page for every project at once; **Settings**, **Server Usage** (owner); **Activity** for the audit log. A viewer of a project may read all of its apps' logs, usage and metrics.

## Logs

There are two kinds, and they are kept differently.

**The build and deploy log** of one deployment: the build, starting the container, the health check and switching traffic. It is what you read when a deploy fails.

```sh
camp logs --deployment dep_0123456789abcdefghjkmnpqrs
camp logs --deployment dep_0123456789abcdefghjkmnpqrs --follow
camp logs web --deployment dep_0123456789abcdefghjkmnpqrs --tail 500
```

It works for a deployment that failed, whether or not anything is running. With `--follow` on a deployment the command ends with the deployment: exit 0 if it did not fail, exit 7 if it failed or was cancelled. For the one that failed, `camp deployments list` finds its id.

**The runtime log** of the live app: what its process prints to standard output and standard error.

```sh
camp logs web
camp logs web --follow --since 10m
camp logs web --tail 50 --json
camp logs web --raw
```

- `--since` is a duration back from now (`90s`, `10m`, `2h`, `1d`) or a timestamp (`2026-01-01T12:00:00Z`; with no zone it is UTC). `--tail` is how many of the most recent lines to start with (1 to 1000; 200 when not following).
- Each line shows its time and its source: `build`, `runtime`, or `system` (the platform's own words, such as why a deployment failed). `--raw` prints the lines alone.
- The lines are on standard output, so you can pipe them into `grep`; progress is on standard error. `--json` prints one JSON object per line, ending with an `end` event. Following the running app ends on Ctrl-C.
- With no app named, the only app of the project is used. With nothing running, the server answers 409 (exit 11) and says what to do: look at the deployment's own log instead.

A token needs the `logs:read` scope (one of the three defaults). Without it, the last log lines of a failure are hidden but its diagnosis is not.

What is kept:

- **A deployment's log** is a file on the server, at most **10 MB**: after that, ordinary lines are dropped (the platform's own last lines about how it ended are still written). Known secret values are masked before a line is stored. Retention removes the log (and the image and the kept source) of old deployments: it keeps those of the live deployment, one in progress, the last ten that went live, and the newest ten that failed or never went live, so a recent failure can still be read. A removed log answers `not_found` with the reason `log_removed` (exit 5). The deployment and its failure diagnosis stay: `camp deployments get <id>`.
- **The runtime log** is Docker's own log of the app's container, rotated by Docker at 10 MB in 3 files per container. It is a window of recent output, not an archive. If you need to keep logs or search them, send them out with a [log drain](log-drains.md): that is what drains are for.

In the dashboard: the app's **Logs** page (runtime) and a deployment's page (its build log). For an agent: `get_app_logs`, `get_build_logs`.

## Usage: CPU, memory, disk

```sh
camp usage
camp usage --range 24h --app web
camp usage --range 7d --json
camp usage --environment all
```

An app's CPU, memory (against its limit), network, block IO and disk, now and the peak over the last `1h` (the default), `24h` or `7d`. It is sampled once a minute and kept by the minute for a day and by the hour for 7 days. The default counts production's containers; `--environment all` adds previews and the older version kept for skew protection, and an environment id counts just that one. A viewer may read.

`get_project_usage` gives the newest production figure of every app in a project, one row each. In the dashboard, the app's **Overview** page has the charts.

An app that is killed for using more than its memory limit fails or restarts with `out_of_memory`: see [Troubleshooting](troubleshooting.md#a-deploy-failed). Raise the limit with `camp apps set <app> --memory <MB>`.

### The server itself

The owner can see the server's own CPU, memory and the free disk of its data folder, over the last hour or day (by the minute) or 7 days (by the hour). In the dashboard: **Settings**, **Server Usage**. For an agent: `get_host_usage` (the API is `GET /v1/usage/host`). There is no `camp` command for it yet. `camp server doctor` is the command-line check, and it warns when the disk or memory runs low: see [Server administration](server-admin.md#is-it-healthy).

## Metrics: requests

```sh
camp metrics
camp metrics --range 24h --app web --routes 20
camp metrics --account --range 7d
camp metrics --range 6h --json
```

An app's requests as the proxy (Caddy) saw them: how many, how many answered 2xx, 3xx, 4xx and 5xx, bytes sent, the median, 95th and 99th percentile time to answer, and the busiest routes. `--range` is `1h` (the default), `6h`, `24h`, `7d` or `30d`; `--environment` is `production` (the default), `preview`, `all` or an environment id. `--account` shows every project you can see, busiest first.

- It is the right place to see that **a deploy broke or slowed a route**: a rise in 5xx, or in the 95th percentile, after a deployment.
- Figures are kept by the minute for 7 days and by the hour for 30.
- **No address, user agent or query string is kept.** Routes show the path with ids and numbers replaced (`/users/:id`), so one route is one row. The proxy's own log file keeps paths as visitors sent them (without query strings) for about two days until it rolls off, so an app should not put secrets or personal data in its paths.
- Times are how long the proxy took to answer, within about 12 percent.

In the dashboard: the app's **Observability** page, and the account's **Observability** for every project. For an agent: `get_app_metrics`, `get_account_metrics`.

### The request log

Individual requests are not listed in the dashboard, the CLI or by a tool: the figures above are made from the proxy's access log, one line per request, and only the totals are kept. To keep or search the requests themselves, a [log drain](log-drains.md) with the source `request` sends one line per request (method, path, status, time, bytes) to a service you choose. The [firewall](firewall.md) shows counts of what it denied, challenged or rate limited.

## Uptime

Basecamp asks the health path of every app that has a live production version once a minute. It is the same check that sends the `app.down` notification, and the account's **Observability** page shows what it recorded:

- **Uptime**: for each app, whether it answers now, the share of the range it was up, how many incidents there were and the time down.
- **Incidents**: each one with when it began and ended, how long it lasted, and whether Basecamp restarted the container.

For an agent: `get_uptime`. From the API: `GET /v1/metrics/uptime`.

What the figures count:

- An incident begins at the third failed check in a row. An outage shorter than about three minutes is not counted, and the first two minutes of a longer one are not in its length.
- An app in the middle of a deploy is not checked.
- Time when the server itself was down is not counted: nothing was running to check.
- An app counts from when it was made, if that is later than the start of the range.
- The record is kept for as long as the app exists.

## Alerts

Basecamp has **no alert on CPU, memory, disk or error rate**. What it does tell you about, through [notifications](notifications.md):

- a deploy that failed (`deploy.failed`);
- a production app that stopped answering its health path (`app.down`, and when it recovers);
- a cron job that failed (`cron.failed`);
- a backup that failed (`backup.failed`);
- a domain whose DNS stopped pointing at the server (`domain.misconfigured`).

A server that is running out of disk or memory shows up in `camp server doctor`, which you run yourself (or from a scheduled job of your own: it exits 7 when a check fails). A full disk is the usual way a server dies, so check it from time to time: see [Server administration](server-admin.md).

## The audit log

The audit log records who changed what, and when, newest first. It is **append only**: there is no command, route or tool that edits or removes an event.

```sh
camp audit
camp audit --project my-site --action deployment. --since 7d
camp audit --actor-type token --all --json
camp audit --actor-user usr_0123456789abcdefghjkmnpqrs --since 2d
```

- `--action` is one action such as `deployment.create`, or a prefix ending in a dot such as `deployment.`. Actions cover sign-ins, tokens, projects, apps, deployments, variables, domains, cron, databases, buckets, backups, firewall, notifications, invites, members and users, among others.
- `--actor-type` is `user`, `token` or `server` (made with `camp-admin` on the server); `--actor-user` and `--actor-token` pick one person (including through their tokens) or one token. `--target-type` and `--target-id` pick what was changed.
- `--since` and `--until` take `2d`, `12h`, `90m` or a date. `--limit` is 1 to 100 per page (50 by default); `--all` follows the pages to the end; `--cursor` continues after an earlier page's `nextCursor`.
- Reads are not recorded, except revealing a secret (a cron secret, a flags token). A dry run changes nothing and is not recorded.
- What changed is in each event's `detail`. Secret-looking keys are dropped when it is written, so a value is never in it.

Who may read it: the **owner** sees every event, with the caller's address (`ip`, in `--json`); a **project admin** sees the events of their projects, without addresses; events about no project (setup, tokens, GitHub) are the owner's alone. A token needs the elevated scope `audit:read` and sees no more than its person and its project list allow. In the dashboard: **Activity**, and a project's own Activity page. For an agent: `list_audit_events`.

Use it to answer "who deployed that", "who removed that domain", and "what did this agent token do": every call a token makes is recorded under the token's name. A person's address is personal data held by the log; it stays on your server.

## For agents

- After a deploy that fails, read `camp deployments get <id> --json` (its `failure`) before the log: it names the step and the kind. Then `camp logs --deployment <id>` for the lines.
- To check a deploy did not make things worse, compare `get_app_metrics` for the hour before and after: 5xx and the 95th percentile.
- A secret can appear in an app's own output: the runtime log is the app's, not masked by the platform. Do not paste runtime log lines into a ticket or a chat without reading them.
- Do not poll in a tight loop. `--follow` and `get_app_logs` with `since` avoid it.

UNVERIFIED: the commands above were checked against the CLI's parser, and the retention, limits and figures were read from the server code and the route descriptions. They were not run against a live server by this guide's author. In particular the runtime log's rotation (Docker's `json-file`, 10 MB, 3 files) is the setting the server gives its containers, and was not observed on a running one, and the 12 percent accuracy of response times is the figure the help text states.
