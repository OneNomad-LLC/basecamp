# Web Analytics

Web Analytics shows who visits your apps: visitors, page views, bounce rate, and the top pages, referrers, campaigns, countries, devices, browsers and operating systems. It is counted by your own Basecamp server. No cookie is set, nothing is stored in the visitor's browser, nothing goes to a third party, and neither the visitor's IP address nor their user agent is ever stored. It is off until you turn it on for an app. It is separate from [Speed Insights](speed-insights.md) and uses the same script tag.

## Turn it on

1. Turn the switch on for the app: `camp analytics on` (or, from an agent, `set_app_analytics`). From then on the server takes page views on every address of the app (its own, each preview and every custom domain). `camp analytics off` stops it.
2. Put the script on your pages. It is the tag Speed Insights uses; with `@onenomad/insights` in a Next.js app:

```tsx
// app/layout.tsx
import { SpeedInsights } from "@onenomad/insights/react";
// ...and render <SpeedInsights /> once inside <body>.
```

Any other page, with no package: `<script defer src="/_basecamp/insights/script.js"></script>` in the `<head>`. The server serves the script with one line in front of it that says which of the two jobs (page speed, page views) the app has on, so the tag is the same for both and one switch does not turn on the other. A change of a switch reaches pages within the hour (the script is cached for an hour). The page views go to the same address as the page (`/_basecamp/analytics/v`), so there is no cross-site request; a content security policy of `script-src 'self'` and `connect-src 'self'` is enough.

3. Deploy and visit the app. Figures appear within a few minutes: `camp analytics` (add `--range 30d`, `--environment preview`), or `get_app_analytics` from an agent. `camp analytics --account` and `get_account_analytics` cover every project you can see.

Coming from `@vercel/analytics`: replace its component with the one above. Custom events are not part of this version.

## What is counted

The script sends one page view when a page loads and one for each client-side navigation to another path (`history.pushState`, `replaceState`, back and forward), so single-page apps are counted per route. A change of the query string alone (`?page=2`) is not a new page.

From each view the server keeps:

| Kept | How |
| --- | --- |
| path | without the query string and fragment; no trailing slash; at most 200 characters |
| referrer | the host only (`news.example`, never the page), without `www.`; a link from inside the app is no referrer (direct) |
| UTM values | `utm_source`, `utm_medium` and `utm_campaign`, lower case, at most 100 characters; the rest of the query is read for these three and thrown away |
| country | worked out from the IP address with the DB-IP Lite database in the server image, then the address is dropped |
| device, browser, system | worked out from the user agent: `desktop`, `mobile` or `tablet`; Chrome, Safari, Firefox, Edge, Opera, Samsung Internet or Other; Windows, macOS, iOS, Android, Linux, ChromeOS or Other; then the user agent is dropped |
| visitor | a hash, below |

Requests whose user agent is a robot (search engines, monitors, link previews, scripts, headless browsers) are answered normally and not counted.

### Visitors, without a cookie

A visitor is `sha256(salt, app, IP address, user agent)`, cut to 32 characters. The salt is random, made on the first view of each UTC day, and **deleted when the day is over**. So the same person on the same app counts once for the day, and tomorrow they get another hash that cannot be linked to today's, even by the person running the server. The IP address and the user agent are used for the hash and for the country and device, and are not written anywhere.

The hash is **pseudonymous, not anonymous, until the day's salt is deleted**. The salt sits in the same database as the hashes (it has to: a restart, or a second process, must use the same one), so anyone who can read that database during the day, or in a backup taken then, could test whether a known address and user agent produced a given hash. Once the salt is gone, a hash can no longer be tied back to an address or a person, and a day's backups made after that hold nothing that can. Treat backups of the database from the day's own views like the visitor data they are.

What follows from that, and is worth knowing:

- Visitors over several days are the sum of the days' visitors: someone who comes back on three days is three visitors. A "unique visitors this month" number is not available without tracking people, which this does not.
- The same person on a phone and a laptop, or after their address changes, is two visitors.
- People behind one address with the same browser (an office) can be one visitor.
- Bounce rate is the share of visitors who viewed one page only in that day (or hour).

### How long things are kept

| What | Kept |
| --- | --- |
| each page view (with its visitor hash) | 2 days, only so a day can be worked out again |
| hourly and daily totals; daily figures per page, referrer, UTM value, country, device, browser and system | for as long as the app exists |
| the day's salt | until the day is over |

The figures hold counts, not people, and stay small: a site with a few hundred visitors a week adds a few megabytes a year. Deleting the app deletes them.

Rollups run every two minutes. They can be worked out again from the views, so running them twice changes nothing.

## Reading it

```sh
camp analytics                                  # last 7 days: totals and every top list
camp analytics --range 1d                       # today, by hour
camp analytics --range all                      # everything since the first view
camp analytics --country DE --page /pricing     # only views from Germany of /pricing
camp analytics --referrer ""                    # only direct views
camp analytics --json                           # the whole answer
```

Each filter (`--page`, `--referrer`, `--utm-source`, `--utm-medium`, `--utm-campaign`, `--country`, `--device`, `--browser`, `--os`) keeps only the views with that value and applies to the totals and to every list, the way the dashboard filters by clicking a value. An empty `--referrer` is direct; an empty `--country` is not known.

How exact the figures are: with no filter, or with a filter on country, device, browser or system, visitors and bounce rate are exact. With a filter on a page, referrer or UTM value they are the sums of the matching rows, so a visitor who saw two pages that match is counted for each; the same holds inside the lists of pages, referrers and UTM values. The range `1d` is shown by hour only without a filter; with one it is the day.

The same data is in the API (`GET /v1/projects/{project}/apps/{app}/analytics` and `GET /v1/analytics`), in the MCP tools `get_app_analytics`, `get_account_analytics` and `set_app_analytics` (which takes `dry_run`), and in the dashboard.

## Limits

The intake is cheap and bounded. Bodies over 4 KB are refused. One IP address may send 60 page views a minute and one app 3000; past that the answer is 429 and the view is dropped. Only apps with the switch on are served, and the answer for any other name is the same 404. Each app counts at most 500 different paths, 200 referrers and 200 values of each UTM field a day; the rest are counted as `other`, so a scanner inventing paths fills that many rows and no more. A page on another site cannot post views for yours: the request's `Origin` must be the app's own address.

## Credit

Countries come from the DB-IP Lite country database, CC BY 4.0. **IP geolocation by DB-IP** (<https://db-ip.com>), licence <https://creativecommons.org/licenses/by/4.0/>. Show this wherever countries are shown; `camp analytics` does, and so does the dashboard. LICENSING.md has the same words.
