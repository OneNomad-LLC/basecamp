import { usageRanges } from "@onenomad/schema/entities/usage";
import type { Command } from "commander";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";
import { renderTable } from "../output.ts";
import { resolveAppOrOnly } from "../target-app.ts";

// An app's CPU, memory, network and disk: the newest figure and the highest over the range.

interface Flags { app?: string; range?: string; environment?: string }

const bytes = (n: number | null): string => {
  if (n === null) return "-";
  const units = ["B", "kB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++; }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
};

export default function register(program: Command, ctx: Context): void {
  const cmd = program.command("usage").description("An app's CPU, memory, network and disk: now and the peak over the last hour, day or 7 days")
    .option("--app <app>", "app slug or id (default: the app linked to this folder)")
    .option("--range <range>", `how far back: ${usageRanges.join(", ")} (default 1h)`, "1h")
    .option("--environment <environment>", "production (the default), all (previews and kept older versions too) or an environment id")
    .action(async (opts: Flags) => {
      const range = usageRanges.find((r) => r === opts.range);
      if (!range) throw usageError(`--range is ${usageRanges.join(", ")}, not "${opts.range}".`, "Default: 1h.");
      const { project, app } = await resolveAppOrOnly(ctx, opts.app);
      const u = await ctx.client().usageApp({ params: { project, app }, query: { range, ...(opts.environment ? { environment: opts.environment } : {}) }, signal: ctx.signal });
      if (!u.latest || !u.peak) {
        return ctx.out.result(u, `No usage in the last ${range}: the app has no running ${opts.environment === "all" ? "container" : "production container"} that was sampled (sampling is once a minute).`);
      }
      const { latest: l, peak: p } = u;
      const per = u.resolution === "hour" ? "average minute of the hour" : "minute";
      ctx.out.result(u, [
        renderTable(["", "LATEST", "PEAK"], [
          ["CPU", `${l.cpuPercent}%`, `${p.cpuPercent}%`],
          ["Memory", `${bytes(l.memoryBytes)} of ${bytes(l.memoryLimitBytes)}`, bytes(p.memoryBytes)],
          ["Network in", `${bytes(l.networkRxBytes)} per ${per}`, bytes(p.networkRxBytes)],
          ["Network out", `${bytes(l.networkTxBytes)} per ${per}`, bytes(p.networkTxBytes)],
          ["Disk", bytes(l.diskBytes), bytes(p.diskBytes)],
        ], ctx.out.style),
        `${u.points.length} ${u.resolution === "hour" ? "hourly" : "minute"} samples over ${range}, ${u.environment === "all" ? "all environments" : "one environment"}; 100% CPU is one core.`,
      ].join("\n"));
    });
  helpAfter(cmd, [`${nd} usage`, `${nd} usage --range 24h --app web`, `${nd} usage --range 7d --json`], [exitCodes.forbidden, exitCodes.notFound, exitCodes.usage], [
    "Sampled once a minute, kept by the minute for a day and by the hour for 7 days. The default is production's containers; --environment all adds previews and the older version kept for skew protection. --json: the whole series ({points, latest, peak, ...}).",
    "Which app: --app <slug>, else the one linked to this folder by `deploy`; at a terminal, else the project's only app (it says so). The project comes from --project, then CAMP_PROJECT. A viewer may read.",
  ].join("\n"));
}
