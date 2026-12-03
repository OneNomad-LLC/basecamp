import { brand } from "@nomad-deploy/schema/brand";
import type { Command } from "commander";
import { envNames } from "../config.ts";
import type { Context } from "../main.ts";
import { parseServerInput } from "../server-url.ts";

const nd = brand.cliCommand;

export default function register(program: Command, ctx: Context): void {
  const command = program
    .command("logout")
    .argument("[server-url]", "the server to sign out of (default: the current one)")
    .description("Forget the saved login for a server on this machine (does not revoke the token on the server)");
  ctx.supportsDryRun(command);

  command.action((serverArg: string | undefined) => {
    const server = serverArg ? parseServerInput(serverArg).url : ctx.config.server;
    const saved = server ? ctx.store.read().servers[server] : undefined;
    // Environment variables are not ours to remove, so say when they will still sign this machine in.
    const stillBy = [ctx.flags.token && "--token", ctx.io.env[envNames.token] && envNames.token].filter((s): s is string => Boolean(s));
    const warnEnv = () => {
      if (stillBy.length) ctx.out.warn(`${stillBy.join(" and ")} still gives commands a token. Unset it to be fully signed out.`);
    };

    if (!server || !saved) {
      warnEnv();
      return ctx.out.result(
        { server: server ?? null, removed: false, revoked: false },
        server ? `Not signed in to ${server}: no saved login to remove.` : "Not signed in: no saved login to remove.",
      );
    }
    if (ctx.dryRun) {
      return ctx.out.plan({ dryRun: true, summary: `Would remove the saved login for ${server} from ${ctx.store.path}.`, wouldDo: [{ action: "remove saved token", target: server }], warnings: [] });
    }
    ctx.store.removeServer(server);
    warnEnv();
    ctx.out.result(
      { server, removed: true, revoked: false },
      [
        `Signed out of ${server}: the saved token was removed from ${ctx.store.path}.`,
        "The token itself was NOT revoked on the server, so anyone who copied it can still use it.",
        `To revoke it, sign in to ${server} in a browser and delete the token there (token management needs a browser session).`,
        `Sign in again with \`${nd} login ${server}\`.`,
      ].join("\n"),
    );
  });
}
