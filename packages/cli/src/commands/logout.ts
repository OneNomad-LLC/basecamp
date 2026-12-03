import { brand } from "@nomad-deploy/schema/brand";
import { createClient } from "@nomad-deploy/sdk/client";
import { isNomadApiError, isNomadError } from "@nomad-deploy/sdk/errors";
import type { Command } from "commander";
import { envNames } from "../config.ts";
import type { Context } from "../main.ts";
import { parseServerInput } from "../server-url.ts";

const nd = brand.cliCommand;
/** Logging out must not hang on a server that is down: give the revocation this long. */
const REVOKE_TIMEOUT_MS = 10_000;

/** What happened to the token on the server. `revoked` in the output is true only for the first. */
type Revocation = "revoked" | "already_invalid" | "not_revoked" | "not_attempted";

export default function register(program: Command, ctx: Context): void {
  const command = program
    .command("logout")
    .argument("[server-url]", "the server to sign out of (default: the current one)")
    .description("Revoke the saved token on the server, then forget it on this machine. If the server cannot be reached the token is still forgotten, and you are told it was NOT revoked");
  ctx.supportsDryRun(command);

  /** Ask the server to end the saved token. Never throws: whatever goes wrong is a reason to say "not revoked", not a reason to keep the token. */
  async function revoke(server: string, token: string): Promise<{ revocation: Revocation; why?: string }> {
    try {
      await createClient({ baseUrl: server, token, userAgent: `${nd}-cli/${ctx.cliVersion}`, timeoutMs: REVOKE_TIMEOUT_MS }).tokensRevokeCurrent({ signal: ctx.signal });
      return { revocation: "revoked" };
    } catch (e) {
      // A token the server no longer accepts (revoked from a browser, expired) is already as good as revoked.
      if (isNomadApiError(e) && e.status === 401) return { revocation: "already_invalid" };
      ctx.signal.throwIfAborted();
      const why = isNomadApiError(e) ? `${e.message} (${e.code})` : isNomadError(e) ? e.message : "an unexpected error";
      return { revocation: "not_revoked", why };
    }
  }

  command.action(async (serverArg: string | undefined) => {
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
        { server: server ?? null, removed: false, revoked: false, revocation: "not_attempted" satisfies Revocation },
        server ? `Not signed in to ${server}: no saved login to remove.` : "Not signed in: no saved login to remove.",
      );
    }
    if (ctx.dryRun) {
      return ctx.out.plan({
        dryRun: true,
        summary: `Would revoke the saved token on ${server}, then remove the saved login from ${ctx.store.path}.`,
        wouldDo: [{ action: "revoke token on the server", target: server }, { action: "remove saved token", target: server }],
        warnings: [],
      });
    }

    const { revocation, why } = saved.token ? await revoke(server, saved.token) : { revocation: "not_revoked" as Revocation, why: "no token was saved for it" };
    // Forgotten either way: a token that could not be revoked is no safer sitting in the config file.
    ctx.store.removeServer(server);
    warnEnv();
    const forgot = `the saved token was removed from ${ctx.store.path}`;
    const lines =
      revocation === "revoked"
        ? [`Signed out of ${server}: the token was revoked on the server and ${forgot}.`]
        : revocation === "already_invalid"
          ? [`Signed out of ${server}: the token was already not valid there (revoked or expired), and ${forgot}.`]
          : [
              `Signed out of ${server}: ${forgot}.`,
              `The token was NOT revoked on the server${why ? `, because ${why}` : ""}, so anyone who copied it can still use it.`,
              `To revoke it, sign in to ${server} in a browser and delete the token there (token management needs a browser session). Running \`${nd} logout\` again cannot: the token is gone from here.`,
            ];
    ctx.out.result({ server, removed: true, revoked: revocation === "revoked", revocation }, [...lines, `Sign in again with \`${nd} login ${server}\`.`].join("\n"));
  });
}
