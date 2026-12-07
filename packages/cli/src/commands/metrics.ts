import { metricsRanges, type MetricsTotals } from "@onenomad/schema/entities/metrics";
import type { Command } from "commander";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// An app's requests as the proxy saw them, or every project's: counts, status codes, how long the answers took and the busiest routes.

interface Flags { app?: string; range?: string; environment?: string; account?: boolean; routes?: string }

const ms = (n: number | null): string => (n === null ? "-" : `${n} ms`);
const bytes = (n: number): string => {
  const units = ["B", "kB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
};
const pct = (rate: number): string => `${Math.round(rate * 1000) / 10}%`;
const summary = (t: MetricsTotals): string =>
  `${t.requests} requests (${t.status2xx} 2xx, ${t.status3xx} 3xx, ${t.status4xx} 4xx, ${t.status5xx} 5xx, ${pct(t.errorRate)} errors), ${bytes(t.bytesOut)} sent, answered in ${ms(t.p50Ms)} (median), ${ms(t.p95Ms)} (95th), ${ms(t.p99Ms)} (99th)`;

export default function register(program: Command, ctx: Context): void {
  const cmd = program.command("metrics").description("An app's requests: how many, how they went, how long they took and the busiest routes (or every project's with --account)")
    .option("--app <app>", "app slug or id (default: the app linked to this folder)")
    .option("--account", "every project you can see, busiest first, instead of one app")
    .option("--range <range>", `how far back: ${metricsRanges.join(", ")} (default 1h)`, "1h")
    .option("--environment <environment>", "production (the default), preview, all, or an environment id")
    .option("--routes <n>", "how many routes to list (default 10)", "10")
    .action(async (opts: Flags) => {
      const range = metricsRanges.find((r) => r === opts.range);
      if (!range) throw usageError(`--range is ${metricsRanges.join(", ")}, not "${opts.range}".`, "Default: 1h.");
      const routes = Number(opts.routes);
      if (!Number.isInteger(routes) || routes < 0 || routes > 100) throw usageError(`--routes is a number from 0 to 100, not "${opts.routes}".`);
      const query = { range, ...(opts.environment ? { environment: opts.environment } : {}) };
      if (opts.account) {
        const o = await ctx.client().metricsOverview({ query, signal: ctx.signal });
        if (o.totals.requests === 0) return ctx.out.result(o, `No requests in the last ${range}${opts.environment ? ` (${opts.environment})` : ""}.`);
        return ctx.out.result(o, [
          renderTable(["PROJECT", "REQUESTS", "5XX", "ERRORS", "P95"], o.projects.map((p) => [p.projectSlug, String(p.totals.requests), String(p.totals.status5xx), pct(p.totals.errorRate), ms(p.totals.p95Ms)]), ctx.out.style),
          `All projects: ${summary(o.totals)}.`,
        ].join("\n"));
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const m = await ctx.client().metricsApp({ params: { project, app }, query, signal: ctx.signal });
      if (m.totals.requests === 0) {
        return ctx.out.result(m, `No requests in the last ${range} (${m.environment}). Requests are counted a few seconds after they finish; a server installed before request metrics needs its upgrade to have run.`);
      }
      ctx.out.result(m, [
        `${summary(m.totals)}.`,
        ...(routes > 0 ? [renderTable(["ROUTE", "REQUESTS", "4XX", "5XX", "P50", "P95"], m.routes.slice(0, routes).map((r) => [r.route, String(r.requests), String(r.status4xx), String(r.status5xx), ms(r.p50Ms), ms(r.p95Ms)]), ctx.out.style)] : []),
        `${m.points.length} points of ${m.stepSeconds === 60 ? "a minute" : m.stepSeconds === 3600 ? "an hour" : "6 hours"} over ${range}, ${m.environment}.`,
      ].join("\n"));
    });
  helpAfter(cmd, [`${nd} metrics`, `${nd} metrics --range 24h --app web --routes 20`, `${nd} metrics --account --range 7d`, `${nd} metrics --range 6h --json`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.usage], [
    "Counted from the proxy's access log: kept by the minute for 7 days and by the hour for 30. No address, user agent or query string is kept. The proxy's log file keeps paths as visitors sent them (without query strings) until it rolls off, in about two days, so an app should not put secrets or personal data in its paths. Routes show the path with ids and numbers replaced (`/users/:id`). Times are how long the proxy took to answer, within about 12%. --json: the whole series ({points, totals, routes, ...}).",
    "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.",
  ].join("\n"));
}
