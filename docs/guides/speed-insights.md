# Speed Insights

Speed Insights shows how fast your pages are for real visitors. A small script in the page measures Core Web Vitals in the visitor's browser and sends them to your own Basecamp server, which keeps the 75th percentile per route, device and day and one score for the app. Nothing goes to a third party, no cookie is set, and nothing that identifies a visitor is kept. It is off until you turn it on for an app. The same script tag also carries [Web Analytics](web-analytics.md) (visitors and page views), which has its own switch. This is Basecamp's own: code that uses `@vercel/speed-insights` needs the change below.

## Turn it on

1. Turn the switch on for the app: `camp insights on` (or, from an agent, the `set_app_insights` tool). From then on, every address of the app (its own, each preview and every custom domain) sends `/_basecamp/insights/*` to the Basecamp server instead of to the app, on the same address as the page, so there is no cross-site request and nothing for a content blocker to match on a third-party name. Everything else on the address still goes to the app. `camp insights off` takes the path away again.
2. Add the script to your pages. In a Next.js app:

```sh
pnpm add @onenomad/insights
```

```tsx
// app/layout.tsx
import { SpeedInsights } from "@onenomad/insights/react";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <SpeedInsights />
      </body>
    </html>
  );
}
```

Any other page, with no package at all: `<script defer src="/_basecamp/insights/script.js"></script>` in the `<head>`. The component renders exactly that tag. If you use a content security policy, `script-src 'self'` already allows it; nothing else is loaded and the report goes to the same origin (`connect-src 'self'`).

3. Deploy, then visit the app. Figures appear within a few minutes. Look at them with `camp insights` (add `--range 30d`, `--device mobile`, `--environment preview`), or from an agent with `get_app_insights`.

Coming from `@vercel/speed-insights`: replace `import { SpeedInsights } from "@vercel/speed-insights/next"` with the import above. The component takes no props.

## What is measured

The script uses the browser's own `PerformanceObserver`, with no library:

| Vital | What it is | Good | Poor |
| --- | --- | --- | --- |
| LCP, Largest Contentful Paint | when the biggest thing on screen appeared | up to 2.5 s | over 4 s |
| INP, Interaction to Next Paint | the slowest click, tap or key press, until the screen updated | up to 200 ms | over 500 ms |
| CLS, Cumulative Layout Shift | how much the page jumped around (the worst burst) | up to 0.1 | over 0.25 |
| FCP, First Contentful Paint | when anything first appeared | up to 1.8 s | over 3 s |
| TTFB, Time to First Byte | how long the server took to start answering | up to 0.8 s | over 1.8 s |

The limits are Google's published Core Web Vitals thresholds (<https://web.dev/articles/vitals>). Between the two is "needs improvement". INP only exists if the visitor interacted, and some browsers do not report every vital, so a figure can be missing; it is then left out, never counted as zero.

One report is sent per page view, when the page is hidden or left (the tab is switched, closed or navigated away from). It holds the route (the path only, never the query string), the device and the numbers. The **device** is decided in the browser from the window's width: under 768 pixels is `mobile`, anything else is `desktop`. The **deployment** is the one the app's address served when the report arrived. Routes are cleaned the way the request metrics clean them: numbers, ids, hashes and email addresses become `:id` and `:hash` (`/orders/9f8e...` is `/orders/:id`), at most five segments are kept, and past 100 distinct routes in a day the rest count as `other`.

## The score

The **Real Experience Score** is one number from 0 to 100 for a set of page views. Take the 75th percentile of each vital, score each one, and add them up with weights.

**The 75th percentile** is the value that three quarters of the page views were at or better than, by nearest rank: sort the values, and take the one at position `ceil(0.75 x count)`. For eight page views with LCP 1000, 1200, 1400, 1600, 1800, 2000, 2200 and 5000 it is the sixth, 2000 ms: one very slow visit does not move it, three of eight would.

**One vital's score** is continuous, in three stretches (`good` and `poor` are the limits in the table):

- from 0 to `good`: 100 falling to 90;
- from `good` to `poor`: 90 falling to 50;
- from `poor` to twice `poor`: 50 falling to 0, and 0 beyond.

So an LCP of 2500 ms scores 90, 3250 ms scores 70, 4000 ms scores 50 and 8000 ms or more scores 0. Anything 90 or above is good, 50 to 89 needs improvement, below 50 is poor.

**The weights** are LCP 30, INP 25, CLS 25, FCP 10, TTFB 10 (the three Core Web Vitals carry 80 of 100). The score is the weighted mean of the scores of the vitals that have a value, rounded to a whole number. A vital with no value is left out and the weights of the others are scaled to fill its place, so a site where nobody interacted is not marked down for INP:

```
score = round( sum(weight x score) / sum(weight)  over the vitals that have a value )
```

Worked example: LCP 3250 (score 70), every other vital at 0 (score 100), no INP: `(30 x 70 + 25 x 100 + 10 x 100 + 10 x 100) / 75 = 88`. These figures are tests (`packages/schema/test/insights.test.ts`), and so is the eight-page-view example above (`apps/server/test/insights.test.ts`).

**Over a range.** The server keeps the exact 75th percentile for each day, route, device and deployment. A longer range (7 or 30 days, all routes) is the mean of those daily figures, each weighted by its page views, and the score is worked out from the means. That is close to the true percentile of the whole range but not equal to it: a percentile of percentiles is an approximation. Compare days or deployments rather than reading small differences.

## What is kept

- **Reports** (one row per page view: time, route, device, deployment and the numbers) are kept **2 days**, only so that each day's 75th percentile can be worked out exactly. They are rolled up every two minutes.
- **Daily figures** (per app, environment, day, route, device and deployment: page views, the five 75th percentiles and the score) are kept **90 days**, which is the longest range you can ask for.
- Turning it off stops collecting at once; what was kept stays until it expires. Deleting the app deletes it.

Nothing identifies a visitor. The script sets no cookie and reads no storage, cookie or user-agent string. The server receives the request through Caddy and keeps none of what comes with it: the visitor's address, the user agent, the referrer, cookies and the query string are not stored (the report's own body holds only the fields above, and a field that is not on the list is dropped). There is no visitor id, so two page views cannot be tied together, and nothing is shared with anyone. Because nothing personal is kept, there is no consent banner to build for it, but check that against the rules that apply to you.

## Limits and safety

- **Rate limit.** One app takes at most **600 reports a minute**; past that the answer is `429` with the seconds to wait, and the reports are dropped. A busy site loses some of its page views at the top of the minute and keeps a representative share.
- **Validation.** Every field is checked: the device is `mobile` or `desktop`, each timing is a number from 0 to 600,000 ms, CLS from 0 to 100, the route is 1 to 200 characters, and at least one vital is present. A report that fails is refused with `400` and nothing is stored. A body over 2 KB is refused.
- **Same origin.** A report whose `Origin` is a different site from the address it was sent to is refused (`403`), so a page on another site cannot forge figures for yours.
- **The route exists only while the switch is on.** Switched off, the address has no insights path at all (it is the app's own `404`), and the server refuses reports for the app too.
- The script is cached for an hour by browsers (`cache-control: public, max-age=3600`), and is the same few kilobytes for every app.

## If nothing shows up

- `camp insights` says "no page views were reported": the switch is on, but the pages do not carry the tag, or nobody has visited since. Open the page, then leave it (switch tabs or close it), because the report is sent when the page is hidden. In the browser's network tab you should see a request to `/_basecamp/insights/v` answered `204`.
- `camp insights on` is refused with "does not know its own address for the proxy": the server was installed before Speed Insights existed. Run the upgrade (`camp-admin upgrade --version <version>`, or the installer again), which brings the setting `CAMP_SERVER_DIAL`.
- `/_basecamp/insights/script.js` is `404`: the switch is off for that address, or the address is not one of the app's.
- A preview's figures are in the **preview** environment, not production: `camp insights --environment preview`.
