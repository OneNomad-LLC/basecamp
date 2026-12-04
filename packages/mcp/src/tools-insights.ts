import { insightsDevices, insightsRanges } from "@onenomad/schema/entities/insights";
import { z } from "zod";
import { project, app, tool, written, read, dry, insightsText, type ToolDef } from "./kit.ts";

// Speed Insights: real visitors' Core Web Vitals, and the per-app switch.
export const insightsTools: ToolDef[] = [
    tool({
      name: "get_app_insights", title: "Get an app's Speed Insights", ops: ["insightsApp"],
      input: z.object({
        project, app,
        range: z.enum(insightsRanges).default("7d").describe("How many days back, today included."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id from list_environments."),
        device: z.enum(["all", ...insightsDevices]).default("all"),
      }),
      description: "Page speed as real visitors' browsers measured it: the 75th percentile of LCP, INP, CLS, FCP and TTFB and the Real Experience Score (0 to 100: 90 and up good, 50 to 89 needs improvement, below 50 poor), for the range, by day, by route (paths with ids replaced by `:id`), by device and by deployment. Use it to see that a deploy made a page slower: compare `deployments` or `days`. `enabled: false` means the app's switch is off (turn it on with set_app_insights). Nothing about the visitors is kept. Returns `{ totals, devices, days, routes, deployments, ... }`.",
      run: async (a, { client, signal }) => {
        const i = await client.insightsApp({ params: { project: a.project, app: a.app }, query: { range: a.range, device: a.device, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        if (!i.enabled) return read(i, `Speed Insights is off for this app. Turn it on with set_app_insights, then the app's pages need ${i.scriptTag}.`);
        const worst = i.routes.filter((r) => r.score !== null).sort((x, y) => x.score! - y.score!).slice(0, 3).map((r) => `${r.route} score ${r.score} (${r.samples} views)`).join("; ");
        return read(i, i.totals.samples ? `Over ${i.range} (${i.environment}, ${i.device}): ${insightsText(i.totals)}.${worst ? ` Slowest routes: ${worst}.` : ""}` : `No page views reported in the last ${i.range} (${i.environment}). The pages need ${i.scriptTag}.`);
      },
    }),
    tool({
      name: "get_account_insights", title: "Get Speed Insights of every project", ops: ["insightsOverview"],
      input: z.object({
        range: z.enum(insightsRanges).default("7d").describe("How many days back, today included."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
        device: z.enum(["all", ...insightsDevices]).default("all"),
      }),
      description: "Page speed of every project the token can see: the Real Experience Score and the 75th percentile of LCP, INP, CLS, FCP and TTFB for all of them, and for each project and its apps, busiest first. Returns `{ totals, projects, enabledApps, ... }`.",
      run: async (a, { client, signal }) => {
        const o = await client.insightsOverview({ query: { range: a.range, device: a.device, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const rows = o.projects.slice(0, 10).map((p) => `${p.projectSlug}: ${p.samples} page views, score ${p.score ?? "-"}`).join("; ");
        return read(o, o.totals.samples ? `Over ${a.range} (${o.environment}, ${o.device}): ${insightsText(o.totals)}. By project: ${rows}.` : `No page views reported in the last ${a.range} (${o.environment}). ${o.enabledApps} app(s) have Speed Insights on.`);
      },
    }),
    tool({
      name: "set_app_insights", title: "Turn Speed Insights on or off for an app", ops: ["insightsSet"], idempotent: true,
      input: z.object({ project, app, enabled: z.boolean().describe("true to turn it on, false to turn it off.") }),
      description: "Turn Speed Insights on or off for an app. On: every address of the app (its own, previews, custom domains) sends `/_basecamp/insights/*` to the server, and nothing is collected until the app's pages carry the script tag the answer gives (or the SpeedInsights component of @onenomad/insights). Off: the route is removed and reports are refused; kept figures stay until they expire. Needs the `deploy` scope and the developer role.",
      run: async (a, { client, signal }) => written(await client.insightsSet({ params: { project: a.project, app: a.app }, body: { enabled: a.enabled }, dryRun: dry(a), signal }), (x) => (x.enabled ? `Speed Insights is on. Add ${x.scriptTag} to the app's pages.` : "Speed Insights is off.")),
    }),
];
