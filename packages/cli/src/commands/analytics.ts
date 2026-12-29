import { analyticsFilterKeys, analyticsRanges, type Analytics, type AnalyticsFigures, type AnalyticsFilterKey } from "@onenomad/schema/entities/analytics";
import { GEO_CREDIT } from "@onenomad/schema/geo";
import type { Command } from "commander";
import { canPrompt } from "../confirm.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// Web Analytics: visitors, page views and bounce rate, the top lists, and the per-app switch. Filters are the options named like the query's: --page, --referrer, --utm-source, ...

type Flags = { app?: string; account?: boolean; range?: string; environment?: string; limit?: string } & Partial<Record<AnalyticsFilterKey, string>>;
const FILTER_FLAGS: Record<AnalyticsFilterKey, string> = {
  page: "only views of this path", referrer: "only views from this referrer host (\"\" for direct)", utmSource: "only views with this utm_source", utmMedium: "only views with this utm_medium",
  utmCampaign: "only views with this utm_campaign", country: "only views from this country (two letters; \"\" for not known)", device: "only desktop, mobile or tablet", browser: "only this browser", os: "only this operating system",
};
const flagName = (k: AnalyticsFilterKey): string => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const pct = (n: number | null): string => (n === null ? "-" : `${Math.round(n * 1000) / 10}%`);
const line = (f: AnalyticsFigures): string => `${f.visitors} visitors, ${f.pageViews} page views, bounce rate ${pct(f.bounceRate)}`;
const list = (title: string, rows: Analytics["pages"], none: string, ctx: Context): string =>
  rows.length === 0 ? "" : renderTable([title, "VISITORS", "VIEWS", "BOUNCE"], rows.map((r) => [r.value ?? none, String(r.visitors), String(r.pageViews), pct(r.bounceRate)]), ctx.out.style);

export default function register(program: Command, ctx: Context): void {
  const cmd = program.command("analytics").description("An app's Web Analytics: visitors, page views, bounce rate and the top pages, referrers, countries, devices, browsers and systems; `on` and `off` switch it")
    .option("--app <app>", "app slug or id (default: the app linked to this folder)")
    .option("--account", "every project you can see, busiest first, instead of one app")
    .option("--range <range>", `how far back: ${analyticsRanges.join(", ")} (default 7d; 1d is today, by hour; all is everything since the first view)`, "7d")
    .option("--environment <environment>", "production (the default), preview, all, or an environment id")
    .option("--limit <n>", "how many entries in each list (default 10)", "10");
  for (const k of analyticsFilterKeys) cmd.option(`--${flagName(k)} <value>`, FILTER_FLAGS[k]);
  cmd.action(async (opts: Flags) => {
    const range = analyticsRanges.find((r) => r === opts.range);
    if (!range) throw usageError(`--range is ${analyticsRanges.join(", ")}, not "${opts.range}".`, "Default: 7d.");
    const limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw usageError(`--limit is a number from 1 to 50, not "${opts.limit}".`);
    const environment = opts.environment ? { environment: opts.environment } : {};
    if (opts.account) {
      const o = await ctx.client().analyticsOverview({ query: { range, ...environment }, signal: ctx.signal });
      if (o.totals.pageViews === 0) return ctx.out.result(o, `No page views ${range === "all" ? "yet" : `in the last ${range}`}${opts.environment ? ` (${opts.environment})` : ""}. ${o.enabledApps} app${o.enabledApps === 1 ? " has" : "s have"} Web Analytics on.`);
      return ctx.out.result(o, [
        renderTable(["PROJECT", "VISITORS", "VIEWS", "BOUNCE"], o.projects.map((p) => [p.projectSlug, String(p.visitors), String(p.pageViews), pct(p.bounceRate)]), ctx.out.style),
        `All projects, ${o.environment}, ${o.from} to ${o.to}: ${line(o.totals)}.`,
      ].join("\n"));
    }
    const { project, app } = await resolveAppOrOnly(ctx, opts.app);
    const filters = Object.fromEntries(analyticsFilterKeys.filter((k) => opts[k] !== undefined).map((k) => [k, opts[k]!]));
    const a: Analytics = await ctx.client().analyticsApp({ params: { project, app }, query: { range, limit, ...environment, ...filters }, signal: ctx.signal });
    if (!a.enabled) return ctx.out.result(a, `Web Analytics is off for this app. Turn it on: \`${nd} analytics on\`, then add ${a.scriptTag} to the app's pages (or the SpeedInsights component of @onenomad/insights, which sends page views too).`);
    if (a.totals.pageViews === 0) return ctx.out.result(a, `Web Analytics is on, and no page views match in the range ${a.range} (${a.environment}). Pages need ${a.scriptTag}; figures appear within a few minutes of the first visit.`);
    ctx.out.result(a, [
      `${a.environment}, ${a.from} to ${a.to}${Object.keys(filters).length ? `, ${Object.entries(filters).map(([k, v]) => `${k} = ${v || "none"}`).join(", ")}` : ""}: ${line(a.totals)}.`,
      list("PAGE", a.pages, "-", ctx), list("REFERRER", a.referrers, "(direct)", ctx),
      list("UTM SOURCE", a.utmSources, "-", ctx), list("UTM MEDIUM", a.utmMediums, "-", ctx), list("UTM CAMPAIGN", a.utmCampaigns, "-", ctx),
      list("COUNTRY", a.countries, "(unknown)", ctx), list("DEVICE", a.devices, "-", ctx), list("BROWSER", a.browsers, "-", ctx), list("SYSTEM", a.systems, "-", ctx),
      ...(a.countries.length ? [`${GEO_CREDIT.text} (${GEO_CREDIT.licence}, ${GEO_CREDIT.url})`] : []),
    ].filter(Boolean).join("\n"));
  });
  helpAfter(cmd, [`${nd} analytics`, `${nd} analytics --range 30d --app web`, `${nd} analytics --country DE --page /pricing`, `${nd} analytics --account`, `${nd} analytics --json`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.usage], [
    "Visitors, page views and bounce rate over the range, and the top pages, referrers, UTM values, countries, devices, browsers and systems. No cookie is set and no address or user agent is kept: a visitor is a hash that changes every day, so over several days the visitors of each day add up. Bounce rate is the share of visitors who saw one page. Each --page, --referrer, --country ... option keeps only the views with that value, in the totals and in every list. Raw views are kept 2 days, hourly and daily figures for as long as the app exists. --json: the whole answer. Guide: docs/guides/web-analytics.md.",
    "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. --account covers every project you can see. A viewer may read.",
  ].join("\n"));

  for (const enabled of [true, false]) {
    const sub = cmd.command(enabled ? "on" : "off").description(enabled ? "Turn Web Analytics on for the app: the server takes page views from its pages" : "Turn Web Analytics off: page views are refused")
      .option("--app <app>", "app slug or id (default: the app linked to this folder)")
      .action(async (opts: Flags) => {
        // The parent also takes --app, and commander lets it have the flag wherever it is written.
        const { project, app } = await resolveAppOrOnly(ctx, opts.app ?? cmd.opts<Flags>().app, { guess: canPrompt(ctx) });
        const res = await ctx.client().analyticsSet({ params: { project, app }, body: { enabled }, dryRun: ctx.dryRun, signal: ctx.signal });
        if ("dryRun" in res) return ctx.out.plan(res);
        ctx.out.result(res, enabled ? `Web Analytics is on. Add this to the app's pages, or use the SpeedInsights component of @onenomad/insights (it sends page views too):\n  ${res.scriptTag}` : "Web Analytics is off. The figures kept so far stay.");
      });
    ctx.supportsDryRun(sub);
    helpAfter(sub, [`${nd} analytics ${enabled ? "on" : "off"}`, `${nd} analytics ${enabled ? "on" : "off"} --app web --dry-run`], [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.conflict], [
      enabled
        ? "The server takes page views on every address of the app (its own, previews, custom domains). Nothing is collected until the app's pages carry the script tag, which is the one of Speed Insights; Speed Insights itself stays off unless you turn it on. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat."
        : "Page views are refused. What was kept stays. Needs the developer role and, for a token, the `deploy` scope. Safe to repeat.",
      "Which app: --app <slug>, else the one linked to this folder by `deploy`. With no terminal it never guesses for a change.",
    ].join("\n"));
  }
}
