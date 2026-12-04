import { insightsDevices, insightsRanges, type Insights, type InsightsFigures } from "@onenomad/schema/entities/insights";
import { ratingOf, type Vital } from "@onenomad/schema/insights/score";
import type { Command } from "commander";
import { canPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Speed Insights: what visitors' browsers measured (the 75th percentile of the Core Web Vitals and the Real Experience Score), and the per-app switch.

interface Flags { app?: string; account?: boolean; range?: string; environment?: string; device?: string; routes?: string }

const value = (v: Vital, n: number | null): string => {
  if (n === null) return "-";
  const text = v === "cls" ? String(Math.round(n * 1000) / 1000) : n >= 1000 ? `${Math.round(n / 100) / 10} s` : `${Math.round(n)} ms`;
  return `${text} (${ratingOf(v, n).replace("needs-improvement", "needs work")})`;
};
const score = (f: InsightsFigures): string => (f.score === null ? "-" : `${f.score} (${f.rating!.replace("needs-improvement", "needs work")})`);
const line = (f: InsightsFigures): string => `${f.samples} page views, score ${score(f)}: LCP ${value("lcp", f.lcp)}, INP ${value("inp", f.inp)}, CLS ${value("cls", f.cls)}, FCP ${value("fcp", f.fcp)}, TTFB ${value("ttfb", f.ttfb)}`;
const short = (v: Vital, n: number | null): string => value(v, n).replace(/ \(.*\)$/, "");

export default function register(program: Command, ctx: Context): void {
  const cmd = program.command("insights").description("An app's Speed Insights: Core Web Vitals from real visitors and the Real Experience Score; `on` and `off` switch it")
    .option("--app <app>", "app slug or id (default: the app linked to this folder)")
    .option("--account", "every project you can see, busiest first, instead of one app")
    .option("--range <range>", `how far back: ${insightsRanges.join(", ")} (default 7d)`, "7d")
    .option("--environment <environment>", "production (the default), preview, all, or an environment id")
    .option("--device <device>", `${insightsDevices.join(", ")} or all (default all)`, "all")
    .option("--routes <n>", "how many routes to list (default 10)", "10")
    .action(async (opts: Flags) => {
      const range = insightsRanges.find((r) => r === opts.range);
      if (!range) throw usageError(`--range is ${insightsRanges.join(", ")}, not "${opts.range}".`, "Default: 7d.");
      const device = (["all", ...insightsDevices] as const).find((d) => d === opts.device);
      if (!device) throw usageError(`--device is all, ${insightsDevices.join(" or ")}, not "${opts.device}".`);
      const routes = Number(opts.routes);
      if (!Number.isInteger(routes) || routes < 0 || routes > 100) throw usageError(`--routes is a number from 0 to 100, not "${opts.routes}".`);
      if (opts.account) {
        const o = await ctx.client().insightsOverview({ query: { range, device, ...(opts.environment ? { environment: opts.environment } : {}) }, signal: ctx.signal });
        if (o.totals.samples === 0) return ctx.out.result(o, `No page views reported in the last ${range}${opts.environment ? ` (${opts.environment})` : ""}. ${o.enabledApps} app${o.enabledApps === 1 ? " has" : "s have"} Speed Insights on.`);
        return ctx.out.result(o, [
          renderTable(["PROJECT", "VIEWS", "SCORE", "LCP", "INP", "CLS", "FCP"], o.projects.map((p) => [p.projectSlug, String(p.samples), p.score === null ? "-" : String(p.score), short("lcp", p.lcp), short("inp", p.inp), short("cls", p.cls), short("fcp", p.fcp)]), ctx.out.style),
          `All projects, ${o.environment}, ${o.from} to ${o.to}: ${line(o.totals)}.`,
        ].join("\n"));
      }
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const i: Insights = await ctx.client().insightsApp({ params: { project, app }, query: { range, device, ...(opts.environment ? { environment: opts.environment } : {}) }, signal: ctx.signal });
      if (!i.enabled) return ctx.out.result(i, `Speed Insights is off for this app. Turn it on: \`${nd} insights on\`, then add ${i.scriptTag} to the app's pages (or the SpeedInsights component of @onenomad/insights).`);
      if (i.totals.samples === 0) {
        return ctx.out.result(i, `Speed Insights is on, and no page views were reported in ${i.range} (${i.environment}). Pages need ${i.scriptTag} (or the SpeedInsights component); figures appear within a few minutes of the first visit.`);
      }
      ctx.out.result(i, [
        `${i.environment}, ${i.from} to ${i.to}, ${i.device === "all" ? "all devices" : i.device}: ${line(i.totals)}.`,
        ...(i.devices.mobile && i.devices.desktop ? [`Mobile: ${line(i.devices.mobile)}.`, `Desktop: ${line(i.devices.desktop)}.`] : []),
        ...(routes > 0 ? [renderTable(["ROUTE", "VIEWS", "SCORE", "LCP", "INP", "CLS", "FCP", "TTFB"], i.routes.slice(0, routes).map((r) => [r.route, String(r.samples), r.score === null ? "-" : String(r.score), short("lcp", r.lcp), short("inp", r.inp), short("cls", r.cls), short("fcp", r.fcp), short("ttfb", r.ttfb)]), ctx.out.style)] : []),
        ...(i.deployments.length > 1 ? [renderTable(["DEPLOYMENT", "VIEWS", "SCORE", "LCP"], i.deployments.slice(0, 5).map((d) => [d.deploymentId ?? "unknown", String(d.samples), d.score === null ? "-" : String(d.score), short("lcp", d.lcp)]), ctx.out.style)] : []),
      ].join("\n"));
    });
  helpAfter(cmd, [`${nd} insights`, `${nd} insights --range 30d --device mobile --app web`, `${nd} insights --account`, `${nd} insights --routes 20 --json`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.usage], [
    "The 75th percentile of LCP, INP, CLS, FCP and TTFB from real visitors' browsers, and the Real Experience Score (0 to 100: 90 and up good, 50 to 89 needs work, below 50 poor; the formula is in docs/guides/speed-insights.md). The 75th percentile is exact for each day, route, device and deployment; a range is the mean of its days' figures weighted by page views. Nothing about the visitor is kept. --json: the whole answer ({totals, devices, days, routes, deployments, ...}).",
    "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.",
  ].join("\n"));

  for (const enabled of [true, false]) {
    const sub = cmd.command(enabled ? "on" : "off").description(enabled ? "Turn Speed Insights on for the app: its addresses send /_basecamp/insights/* to the server" : "Turn Speed Insights off: the route is removed and reports are refused")
      .option("--app <app>", "app slug or id (default: the app linked to this folder)")
      .action(async (opts: Flags) => {
        // The parent also takes --app, and commander lets it have the flag wherever it is written.
        const { project, app } = await resolveAppOrOnly(ctx, opts.app ?? cmd.opts<Flags>().app, { guess: canPrompt(ctx) });
        const res = await ctx.client().insightsSet({ params: { project, app }, body: { enabled }, dryRun: ctx.dryRun, signal: ctx.signal });
        if ("dryRun" in res) return ctx.out.plan(res);
        ctx.out.result(res, enabled ? `Speed Insights is on. Add this to the app's pages, or use the SpeedInsights component of @onenomad/insights:\n  ${res.scriptTag}` : "Speed Insights is off. The figures kept so far stay until they expire (90 days).");
      });
    ctx.supportsDryRun(sub);
    helpAfter(sub, [`${nd} insights ${enabled ? "on" : "off"}`, `${nd} insights ${enabled ? "on" : "off"} --app web --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], [
      enabled
        ? "Caddy sends /_basecamp/insights/* on every address of the app (its own, previews, custom domains) to the server, which serves the script and takes the reports. Nothing is collected until the app's pages carry the script tag. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat."
        : "Removes the route from every address of the app and refuses reports. What was kept stays until it expires. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.",
      "Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.",
    ].join("\n"));
  }
}
