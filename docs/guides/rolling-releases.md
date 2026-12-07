# Rolling releases

A rolling release sends a production deploy out in stages. The new version gets a share of the visitors while the old version keeps running and serves the rest. After each stage's wait the share grows, until the new version has everyone. If the new version starts answering with errors, the release rolls back by itself. It is off by default, per app. An app with it off deploys exactly as before: all traffic switches at once.

Turn it on in the app's **Settings** (the Rolling releases card), or with `camp rollout settings`. The API is `/v1/projects/{project}/apps/{app}/rollouts`, and the MCP tools are `list_rollouts`, `get_rollout_settings`, `update_rollout_settings`, `hold_rollout`, `resume_rollout`, `promote_rollout` and `abort_rollout`. Changing settings, holding, resuming, promoting and aborting need the admin role on the project and, for a token, the `deploy` scope. Everyone with access can read.

## Stages

A stage is a share of visitors on the new version (1 to 99) and a wait in minutes. The default is 10% for 5 minutes, then 50% for 5 minutes. The shares must rise from one stage to the next, and there are at most 10 stages. 100% is not a stage: the release completes after the last stage's wait, the old version stops and the route goes back to one version.

```sh
camp rollout settings --enable --stages 10:5,50:10     # 10% for 5 minutes, then 50% for 10
camp rollout settings --manual                         # wait at the first stage until someone promotes
camp rollout settings --dry-run --enable               # show what it would change
```

With **auto-advance** on, each stage moves on by itself when its wait is over. With it off, a release waits at its first stage until you promote it.

## What visitors see

While a release runs the proxy draws each new visitor's version at random, by weight (at 10%, each new visitor has a one in ten chance of the new version; it is not a rotation, so a proxy reload or another app's deploy never changes the odds), and sets a cookie, `nd_release`, so a visitor stays on the version they were first sent to, across stages, until the release ends. The cookie holds a keyed hash of the version's deployment id, so it cannot be made up, and one left by an earlier release pins nothing. The deploy's own health check carries the new version's cookie, so it tests the new version whatever the weights are. A visitor who comes back after it ends gets the new version. A deploy of an app with the setting off never sets the cookie.

The old version keeps running for the whole release, so a rollback is instant: nothing is rebuilt or restarted. Skew protection (the previous version kept for open tabs) pauses while a release runs, because the old version is already running.

## The 5xx rule

The proxy's access log now names the version that answered. Each request the new version answers counts toward the current stage. If, in a stage, the new version has answered at least 20 requests and more than 5% of them were 5xx, the release rolls back: everyone goes back to the old version, which becomes the live deployment again, and the new version stops. The counts start again at each stage.

- The rule needs **request metrics** (the access log) on for the server. Without them there is nothing to count, and a release only moves by its waits and by hand.
- It applies while a release is held, too. A hold stops the stages, not the safety net.
- A request the old version answers is never counted against the new one. A 502 from a new version that is down counts, since the proxy could not reach it.

## Hold, resume, promote, abort

```sh
camp rollout list                      # the app's releases, newest first
camp rollout hold                      # stop advancing; both versions keep their share
camp rollout resume                    # the current stage's wait starts again
camp rollout promote                   # the next stage now (the last one ends the release)
camp rollout promote --complete        # everyone to the new version now; the old one stops
camp rollout abort                     # everyone back to the old version; the new one stops
```

Each takes a release id (`rol_...`) or, with none, acts on the app's running release. Every change takes `--dry-run`. In the dashboard these are the buttons on the deployment page's Rolling Release card, which shows the share, the stage, the new version's 5xx count and when the next stage starts.

## Good to know

- **One release per app.** A new production deploy while a release runs ends it (aborted, with the reason "a newer deployment") and starts a new one against the version that was serving before, not against the version it replaced. A manual rollback ends the release too. Rollbacks themselves are never staged.
- **Restarts.** A release lives in the database. After a server restart it picks up at the stored stage: the proxy's route is set again from the database at start, and the stage's wait continues from when the stage began.
- **Previews.** Only production deploys are staged. Preview deploys switch at once.
- **A new version that never became healthy** never starts a release: the deploy fails before traffic switches, as it always did.
