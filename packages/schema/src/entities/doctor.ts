import { z } from "zod";
import { openEnum } from "../open-enum.ts";
import { timestamp } from "./common.ts";

// What `camp server doctor` and `camp-admin doctor` report (F26): one entry per check of the server's health, each with what to do about it.

export const doctorStatuses = ["ok", "warn", "fail"] as const;

export const doctorCheckSchema = z.object({
  name: z.string().describe("The check: disk, memory, docker, builder_image, certificates, backup, off_server, version, migrations, services, storage."),
  status: openEnum(doctorStatuses).describe("`ok`, `warn` (needs attention soon) or `fail` (broken or about to be)."),
  message: z.string().describe("What was found, with the numbers."),
  fix: z.string().nullable().describe("What to do about it; null when the check is ok."),
}).meta({ id: "DoctorCheck" });

export const doctorReportSchema = z.object({
  ok: z.boolean().describe("False when any check failed. Warnings do not make it false."),
  version: z.string().describe("The server's version."),
  checkedAt: timestamp,
  checks: z.array(doctorCheckSchema),
}).meta({ id: "Doctor" });
export type DoctorCheck = z.infer<typeof doctorCheckSchema>;
export type DoctorReport = z.infer<typeof doctorReportSchema>;

/** The text of a report, one line per check with its fix under it: what `camp server doctor` and `camp-admin doctor` print. */
export function doctorText(r: DoctorReport): string {
  const mark: Record<string, string> = { ok: "ok   ", warn: "WARN ", fail: "FAIL " };
  const lines = r.checks.flatMap((c) => [`${mark[c.status] ?? "?    "} ${c.name}: ${c.message}`, ...(c.fix ? [`      fix: ${c.fix}`] : [])]);
  const fails = r.checks.filter((c) => c.status === "fail").length;
  const warns = r.checks.filter((c) => c.status === "warn").length;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const summary = fails ? `${plural(fails, "check")} failed${warns ? `, ${plural(warns, "warning")}` : ""}.` : warns ? `Nothing failed; ${plural(warns, "warning")}.` : "Everything is fine.";
  return [`Server ${r.version}, checked ${r.checkedAt}`, ...lines, "", summary].join("\n");
}
