import type { LogLine } from "@nomad-deploy/schema/routes/logs";
import type { Command } from "commander";
import { deploymentIdArg } from "../deployment-view.ts";
import { exitCodes, usageError } from "../errors.ts";
import { helpAfter, nd } from "../help.ts";
import { followLog, parseSince, parseTail, printLog, type LogEvent, type LogSource } from "../log-stream.ts";
import type { Context } from "../main.ts";
import { resolveApp } from "../resolve.ts";
import { resolveAppOrOnly } from "../target-app.ts";

interface Flags {
  deployment?: string;
  follow?: boolean;
  since?: string;
  tail?: string;
  raw?: boolean;
}

const DEFAULT_TAIL = 200;

export default function register(program: Command, ctx: Context): void {
  const logs = program
    .command("logs")
    .description("Read an app's logs. With --deployment: the build and deploy log of that deployment. Without: the running app's output")
    .argument("[app]", "app slug or id; not needed with --deployment")
    .option("--deployment <id>", "read the build and deploy log of this deployment (dep_...), for example the one that failed")
    .option("--follow", "keep reading as lines arrive: a deployment until it ends, the running app until you press Ctrl-C")
    .option("--since <time>", "only lines from then on: a duration back from now (90s, 10m, 2h, 1d) or a timestamp (2026-01-01T12:00:00Z; with no zone it is UTC)")
    .option("--tail <n>", `how many of the most recent lines to start with (1 to 1000; ${DEFAULT_TAIL} when not following)`)
    .option("--raw", "print the lines only, with no time and source in front (text mode)")
    .action(async (appArg: string | undefined, opts: Flags) => {
      const since = opts.since === undefined ? undefined : parseSince(opts.since, ctx.now());
      const tail = opts.tail === undefined ? undefined : parseTail(opts.tail);
      const raw = Boolean(opts.raw);
      const client = ctx.client();

      // What differs between the two logs: where recent lines come from and how a live stream is opened.
      let source: LogSource;
      let recent: (query: { tail: number; since?: string }) => Promise<{ lines: LogLine[] }>;
      let open: (from: string | undefined, signal: AbortSignal) => AsyncIterable<LogEvent>;
      if (opts.deployment !== undefined) {
        const params = { deploymentId: deploymentIdArg(opts.deployment, "--deployment") };
        if (appArg !== undefined) {
          // The form the help shows (`logs web --deployment dep_...`) names an app, so it has to be that app's deployment.
          const named = await resolveApp(ctx, appArg);
          const [row, found] = await Promise.all([
            client.appsGet({ params: named, signal: ctx.signal }),
            client.deploymentsGet({ params, signal: ctx.signal }),
          ]);
          if (found.appId !== row.id) {
            throw usageError(
              `Deployment ${params.deploymentId} does not belong to app ${row.slug}.`,
              `Leave the app name out (\`${nd} logs --deployment ${params.deploymentId}\`), or name the app it belongs to. \`${nd} deployments list ${row.slug}\` shows the deployments of ${row.slug}.`,
              { deploymentId: params.deploymentId, app: row.slug },
            );
          }
        }
        source = "build";
        recent = (query) => client.deploymentLogs({ params, query, signal: ctx.signal });
        open = (from, signal) => client.deploymentLogStream({ params, query: from ? { since: from } : {}, signal });
      } else {
        const { project, app } = await resolveAppOrOnly(ctx, appArg);
        const params = { project, app };
        source = "runtime";
        recent = (query) => client.runtimeLogs({ params, query, signal: ctx.signal });
        open = (from, signal) => client.runtimeLogStream({ params, query: from ? { since: from } : {}, signal });
      }

      if (!opts.follow) {
        const count = tail ?? DEFAULT_TAIL;
        const { lines } = await recent({ tail: count, ...(since && { since }) });
        const out = ctx.out.stream();
        for (const l of lines) printLog(out, l, source, raw);
        out.end("finished");
        if (lines.length === 0) ctx.out.info(source === "build" ? "This deployment has no log lines yet." : "The app has printed nothing in that time.");
        else if (lines.length >= count) {
          const more = opts.deployment ? `, or \`${nd} logs --deployment ${opts.deployment} --follow\` to read from the start` : "";
          ctx.out.info(`Showing the last ${count} lines. ${count < 1000 ? "Use --tail (up to 1000) for more" : "Use --since to move the window"}${more}.`);
        }
        return;
      }

      // Following with --tail: print that many recent lines first, then follow from the last one seen.
      if (tail !== undefined) {
        const { lines } = await recent({ tail, ...(since && { since }) });
        const writer = ctx.out.stream();
        for (const l of lines) printLog(writer, l, source, raw);
        await followLog(ctx, open, { source, raw, since: lines.at(-1)?.timestamp ?? since, printed: lines, writer });
        return;
      }
      await followLog(ctx, open, { source, raw, since });
    });

  helpAfter(
    logs,
    [
      `${nd} logs web --deployment dep_...`,
      `${nd} logs --deployment dep_... --follow`,
      `${nd} logs web --follow --since 10m`,
      `${nd} logs web --tail 50 --json`,
    ],
    [exitCodes.usage, exitCodes.forbidden, exitCodes.notFound, exitCodes.validation, exitCodes.operationFailed, exitCodes.conflict, exitCodes.timedOut],
    [
      "The log IS the result here, so the lines are on stdout (pipe them into `grep` or a file); progress and hints are on stderr. `deploy` is the other way round: its result is the URL on stdout and its build log goes to stderr.",
      "Each line shows its time and source: build (a deployment's log), runtime (the running app), or system (the platform's own, such as why a deployment failed). --raw prints the lines alone.",
      "--deployment reads that deployment's log whether or not the app is running, so it works on a deployment that failed. Without it you get the app's live version; with nothing running the server answers 409 (exit 11) and says what to do.",
      "--follow on a deployment ends by itself with the deployment: exit 0 if it did not fail, exit 7 if it failed or was cancelled. Following the running app ends on Ctrl-C (exit 130) or when the app is replaced or stops (exit 0). A stream that drops is reopened from the last line seen, up to 5 times in a row.",
      "--json prints one JSON object per line: {\"event\":\"log\",\"data\":{\"timestamp\",\"stream\",\"line\"}} for each line, then a last {\"event\":\"end\",\"data\":{\"reason\",\"ok\"}}.",
      "Needs the `logs:read` scope. The project comes from --project, then ND_PROJECT; with neither, the only project you can see is used. With no app named, the only app in the project is used.",
    ].join("\n"),
  );
}
