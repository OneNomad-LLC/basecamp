import { doctorText } from "@onenomad/schema/entities/doctor";
import type { Command } from "commander";
import { CliError, exitCodes } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import type { Context } from "../main.ts";

// The server as a whole (F26): `camp server doctor`. Upgrading is not here: it replaces the server itself, so it runs on the server (`camp-admin upgrade`).

export default function register(program: Command, ctx: Context): void {
  const server = program.command("server").description("The server itself: check its health (owner only)");

  const doctor = server.command("doctor").description("Check disk, memory, Docker, the builder image, certificates, the latest backup and its off-server copy, the version, migrations, databases and object storage")
    .action(async () => {
      const report = await ctx.client().serverDoctor({ signal: ctx.signal });
      ctx.out.result(report, doctorText(report));
      const failed = report.checks.filter((c) => c.status === "fail");
      if (failed.length > 0) {
        throw new CliError({
          code: "operation_failed", message: `${failed.length} of ${report.checks.length} checks failed: ${failed.map((c) => c.name).join(", ")}.`,
          hint: "Each failed check says what to do (the line starting with fix). Run this again after fixing them.", exitCode: exitCodes.operationFailed, detail: { failed: failed.map((c) => c.name) },
        });
      }
    });
  helpAfter(doctor, [`${nd} server doctor`, `${nd} server doctor --json`], [exitCodes.forbidden, exitCodes.operationFailed],
    "Each check is ok, warn or fail, with what was found and what to do. Exits 7 when any check failed (warnings do not). Only the owner may run it. When the API is down, run `camp-admin doctor` on the server.");
}
