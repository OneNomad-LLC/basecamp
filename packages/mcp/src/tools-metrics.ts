import { metricsRanges } from "@onenomad/schema/entities/metrics";
import { usageRanges } from "@onenomad/schema/entities/usage";
import { z } from "zod";
import { project, app, tool, read, totalsText, plural, type ToolDef } from "./kit.ts";

// What an app uses and what its requests were: CPU, memory, network and disk (usage), and the proxy's request counts (metrics).
export const metricsTools: ToolDef[] = [
    tool({
      name: "get_app_usage", title: "Get an app's CPU, memory, network and disk", ops: ["usageApp"],
      input: z.object({
        project, app,
        range: z.enum(usageRanges).default("1h").describe("How far back: `1h` or `24h` by the minute, `7d` by the hour."),
        environment: z.string().min(1).optional().describe("`production` (the default), `all` (previews and kept older versions too) or an environment id from list_environments."),
      }),
      description: "An app's usage, sampled every minute: CPU percent (100 is one core), memory in use against its limit, network bytes in and out per minute, block IO and disk, summed over the containers counted. Returns `{ points, latest, peak, resolution, ... }`; `latest` is null when nothing was sampled (the app is not running). Kept by the minute for a day and by the hour for 7 days.",
      run: async (a, { client, signal }) => {
        const u = await client.usageApp({ params: { project: a.project, app: a.app }, query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const l = u.latest;
        return read(u, l && u.peak
          ? `Over ${a.range} (${plural(u.points.length, u.resolution === "hour" ? "hourly sample" : "minute sample")}): now CPU ${l.cpuPercent}%, memory ${l.memoryBytes} of ${l.memoryLimitBytes} bytes, network ${l.networkRxBytes} in and ${l.networkTxBytes} out bytes per ${u.resolution === "hour" ? "hour-average minute" : "minute"}, disk ${l.diskBytes ?? "not measured yet"} bytes. Peak CPU ${u.peak.cpuPercent}%, memory ${u.peak.memoryBytes} bytes.`
          : `No usage in the last ${a.range}: no sampled container is running.`);
      },
    }),
    tool({
      name: "get_project_usage", title: "Get the usage of a project's apps", ops: ["usageProject"], input: z.object({ project }),
      description: "The newest production usage of every app in a project, one row each: CPU percent, memory against its limit, network and disk. `latest` is null for an app with no running, sampled container. For one app over time use get_app_usage. Returns `{ items }`.",
      run: async (a, { client, signal }) => {
        const u = await client.usageProject({ params: { project: a.project }, signal });
        return read(u, `${plural(u.items.length, "app")}.${u.items.map((x) => `
${x.appSlug}: ${x.latest ? `CPU ${x.latest.cpuPercent}%, memory ${x.latest.memoryBytes} of ${x.latest.memoryLimitBytes} bytes` : "not running"}`).join("")}`);
      },
    }),
    tool({
      name: "get_app_metrics", title: "Get an app's requests, errors and response times", ops: ["metricsApp"],
      input: z.object({
        project, app,
        range: z.enum(metricsRanges).default("1h").describe("How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview` (every preview), `all`, or an environment id from list_environments."),
      }),
      description: "An app's requests as the proxy saw them: how many, by status (2xx to 5xx), bytes sent, and how long the answers took (median, 95th and 99th percentile, milliseconds), over time and for the busiest routes (paths with ids and numbers replaced by `:id`). Use it to see that a deploy broke a route or made one slow: compare the range before and after. Returns `{ points, totals, routes, ... }`. Kept by the minute for 7 days and by the hour for 30. Nothing about the visitors is kept.",
      run: async (a, { client, signal }) => {
        const m = await client.metricsApp({ params: { project: a.project, app: a.app }, query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const top = m.routes.slice(0, 5).map((r) => `${r.route} ${r.requests} requests, ${r.status5xx} 5xx, 95th ${r.p95Ms ?? "-"} ms`).join("; ");
        return read(m, m.totals.requests ? `Over ${a.range} (${m.environment}): ${totalsText(m.totals)}.${top ? ` Busiest routes: ${top}.` : ""}` : `No requests in the last ${a.range} (${m.environment}).`);
      },
    }),
    tool({
      name: "get_account_metrics", title: "Get requests and errors of every project", ops: ["metricsOverview"],
      input: z.object({
        range: z.enum(metricsRanges).default("1h").describe("How far back: `1h` and `6h` by the minute, `24h` and `7d` by the hour, `30d` by 6 hours."),
        environment: z.string().min(1).optional().describe("`production` (the default), `preview`, `all`, or an environment id."),
      }),
      description: "Requests of every project the token can see: the totals over time, and each project's requests, 5xx and 95th percentile time to answer, busiest first. Returns `{ points, totals, projects, ... }`.",
      run: async (a, { client, signal }) => {
        const o = await client.metricsOverview({ query: { range: a.range, ...(a.environment ? { environment: a.environment } : {}) }, signal });
        const rows = o.projects.slice(0, 10).map((p) => `${p.projectSlug}: ${p.totals.requests} requests, ${p.totals.status5xx} 5xx`).join("; ");
        return read(o, o.totals.requests ? `Over ${a.range} (${o.environment}): ${totalsText(o.totals)}. By project: ${rows}.` : `No requests in the last ${a.range} (${o.environment}).`);
      },
    }),
    tool({
      name: "get_uptime", title: "Get the uptime and outages of every app", ops: ["metricsUptime"],
      input: z.object({ range: z.enum(metricsRanges).default("30d").describe("How far back: `1h`, `6h`, `24h`, `7d` or `30d`.") }),
      description: "How much of the range each app with a live production version answered its health check, and each outage: when it began and ended (`endedAt` null: it is still down), how long it lasted and whether the server restarted the container. Read from the app-down monitor, which checks once a minute and counts an outage from the third failed check in a row. Use it to answer how reliable a site has been, or what happened and when. Returns `{ apps, incidents, ... }`: `apps` least uptime first (`uptime` is 0 to 1), `incidents` newest first.",
      run: async (a, { client, signal }) => {
        const u = await client.metricsUptime({ query: { range: a.range }, signal });
        const rows = u.apps.slice(0, 20).map((x) => `${x.projectSlug}/${x.appSlug} ${Math.floor(x.uptime * 10_000) / 100}%${x.downSince ? ` (down since ${x.downSince})` : ""}`).join("; ");
        return read(u, u.apps.length ? `Over ${a.range}: ${plural(u.incidents.length, "outage")}. ${rows}.` : "No app has a live production version, so nothing is watched.");
      },
    }),
];
