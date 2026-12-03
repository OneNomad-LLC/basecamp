import type { Command } from "commander";
import type { Context } from "../main.ts";

// The smallest complete command: reads only, needs no login, prints a result in both modes.
export default function register(program: Command, ctx: Context): void {
  program
    .command("version")
    .description("Print the CLI version and, if a server is configured, the server's version")
    .action(async () => {
      let server: Record<string, unknown> | null = null;
      if (ctx.config.server) {
        const url = ctx.config.server;
        try {
          // health is public, so no login is needed; a short timeout keeps `version` quick when the server is down.
          const health = await ctx.client({ anonymous: true }).healthGet({ signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5000)]) });
          server = { url, reachable: true, version: health.version, status: health.status };
        } catch (e) {
          if (ctx.signal.aborted) throw e; // Ctrl-C ends the command, it is not "the server is down"
          ctx.out.info(`Could not read the server's version from ${url}.`);
          server = { url, reachable: false, version: null, status: null, reason: e instanceof Error ? ctx.out.redact(e.message) : "unknown" };
        }
      }
      const data = { cli: ctx.cliVersion, server };
      const human = [`cli:    ${ctx.cliVersion}`];
      if (server) human.push(server["reachable"] ? `server: ${String(server["version"])} (${String(server["status"])}) at ${String(server["url"])}` : `server: unreachable at ${String(server["url"])}`);
      ctx.out.result(data, human.join("\n"));
    });
}
