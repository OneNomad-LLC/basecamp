# Cron jobs

A cron job makes the server call a path of your app on a schedule. The server sends a `GET` request to the path on the app's live **production** version; your app does the work and answers; a 2xx answer is a success. It works for any app, not only Next.js, and it never calls a preview.

Open **Cron** on the app's page in the dashboard, or use `camp cron`. The API is under `/v1/projects/{project}/apps/{app}/cron`, and the MCP tools are `list_cron_jobs`, `create_cron_job`, `update_cron_job`, `delete_cron_job`, `run_cron_job` and `list_cron_runs`. Changing jobs needs the developer role (a token: the `deploy` scope).

Every command below takes `--project <project> --app <app>`, or runs in a folder you deployed from (which links it to the app). At a terminal, if the project has one app, it is used and the command says so.

## Add a job

```sh
camp cron add "*/15 * * * *" /api/cron/cleanup
camp cron add "0 9 * * 1-5" /api/report --tz Europe/London --timeout 120
camp cron add "@daily" /api/daily --dry-run
```

The first argument is the schedule, the second the path. The path starts with a single `/`, has no host or spaces, and may have a query string. The job calls the **production** version only.

An app can have 20 jobs (the 21st is refused, exit code 11). A schedule or time zone that cannot work is exit code 6. `--disabled` creates the job turned off.

## Schedules are in UTC

A schedule has five fields: `minute hour day-of-month month day-of-week`. It takes numbers, ranges (`1-5`), steps (`*/15`), lists (`1,15`), month and day names, and the shortcuts `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly`. The smallest step is one minute. Seconds fields, `@reboot`, `?`, `L`, `W` and `#` are refused.

**The schedule is read in UTC** unless the job has a time zone. Pass `--tz` with any IANA name (`Europe/London`, `America/New_York`) and the schedule is read on that zone's clock, daylight saving included. A wall time that does not exist (the clock jumps forward) runs once, when the clock jumps. A repeated one (the clock goes back) runs once, at its first occurrence. If you give a person's local time, say which zone you used.

When both day-of-month and day-of-week are restricted (neither starts with `*`), a day matches if **either** does, as in classic cron.

## Protect the path with CRON_SECRET

Every app that has a cron job has a secret. The server sends it on each call as `Authorization: Bearer <secret>`, and the app gets the same value in its environment as `CRON_SECRET` (the same name Vercel uses). **Your app must check it**, or anyone who knows the path can start the job:

```js
// a Next.js route handler, app/api/cron/cleanup/route.js
export function GET(request) {
  if (request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`) return new Response("unauthorized", { status: 401 });
  // ...the work...
  return Response.json({ ok: true });
}
```

- **The first job makes the secret, and it reaches the app with a deploy.** If you add the app's first job after its last deploy, the app does not have `CRON_SECRET` yet: deploy again (`camp deploy`). Until then the server sends a secret the app does not know, and the calls fail.
- A variable of your own named `CRON_SECRET` is kept instead of the platform's. The server then sends that one.
- Print it, or make a new one:

```sh
camp cron secret
camp cron secret --reveal
camp cron secret --rotate
```

`--reveal` needs the owner, a project admin or a token with `secrets:read`, and the view is recorded in the audit log. A rotated secret reaches the app with its next deploy; **until then the server keeps sending the old one**, so deploy right after rotating. In the dashboard: the **Cron** tab, **CRON_SECRET**, **Reveal** and **Rotate**. There is no MCP tool for the secret, on purpose.

## Timeouts

`--timeout` is how long a call may take: 1 to 300 seconds, 60 by default. A call that does not answer in time is recorded as `timed_out`. The server does not follow redirects: an answer of 301 or 302 is a `failed` run, so use the path the app really serves. For work that takes longer than 5 minutes, have the path start the work and answer at once.

One run of a job at a time: if the last run is still going when the next is due, the new one is `skipped`.

## See runs

```sh
camp cron list
camp cron runs crn_...
camp cron run crn_...
```

`camp cron list` shows each job's id, schedule, zone, path, next run, latest outcome and source. `cron runs` lists the runs, newest first, with the outcome, the status code, the duration and a short note. `cron run` calls the path **now**, once, whether or not the job is turned on, and answers at once with the run in state `running`. Runs are kept 30 days.

| Outcome | Meaning |
|---|---|
| `succeeded` | the app answered with a 2xx |
| `failed` | any other answer (the note says which), or the app could not be reached |
| `timed_out` | the app did not answer within the timeout |
| `skipped` | not called: the previous run was still going, or the app has no live version |
| `missed` | the server was not running when it was due; nothing is made up afterwards |

A run never stores what the app answered, only the status code and a short sentence. Read your app's own [logs](../cli/reference.md#camp-logs) for the detail.

## Change, turn off, delete

```sh
camp cron update crn_... --schedule "0 * * * *"
camp cron update crn_... --tz Europe/London --timeout 120
camp cron update crn_... --disable
camp cron update crn_... --enable
camp cron rm crn_... --dry-run
camp cron rm crn_... --yes
```

Fields you do not give are kept. Changing the schedule or turning a job on works out the next run from now. A turned-off job does not run on its schedule, but `cron run` still works. Deleting removes the job and its run history, and a call already in progress is not stopped. At a terminal `rm` asks you to type the id; with no terminal or `--json` it needs `--yes`.

## Jobs from vercel.json

If the app's root directory has a `vercel.json` with crons, they become jobs when a production deployment goes live:

```json
{ "crons": [{ "path": "/api/x", "schedule": "0 5 * * *" }] }
```

- These jobs have the source `vercel.json` (shown in `camp cron list`), run in **UTC** as on Vercel, and get a 300-second timeout when they are made.
- Each production deploy puts them back in step with the file: a new entry is added, a changed schedule is changed, a removed entry is removed. A job you turned off, or whose timeout you changed, keeps that while its path and schedule stay in the file.
- An entry that cannot run (a bad path or schedule, a duplicate) is skipped with a line in the build log. A file that is not valid JSON changes nothing.
- Jobs you add with `cron add` (source `api`) are never touched by the file.
- `cron update` on a `vercel.json` job holds only until the next production deploy puts it back in step with the file.

See [Moving a Next.js app from Vercel](vercel.md) for the rest of a move.

## For agents

- Ask which time zone is meant, or pass `--tz`. Do not assume UTC is the person's local time.
- After the app's first job (or `--rotate`), deploy before expecting calls to succeed.
- `run_cron_job` then `list_cron_runs` shows the result of a test call.

UNVERIFIED: the commands above were checked against the CLI's parser and the route, tool and server code, not run on a live server by this guide's author. The server's own end-to-end test ran a Next.js app with a cron job (scheduled and manual runs succeeded, a `vercel.json` job was made by a deploy).
