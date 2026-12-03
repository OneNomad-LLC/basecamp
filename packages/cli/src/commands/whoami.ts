import type { Command } from "commander";
import { envNames } from "../config.ts";
import { noServer, notSignedIn } from "../errors.ts";
import type { Context } from "../main.ts";

const how = { config: "saved login", env: `environment variable ${envNames.token}`, flag: "--token flag" } as const;
const howJson = { config: "saved-login", env: "environment", flag: "flag" } as const;

export default function register(program: Command, ctx: Context): void {
  program
    .command("whoami")
    .description("Show the server, the user and how this CLI is signed in (never the token)")
    .action(async () => {
      const { server, token, tokenSource } = ctx.config;
      if (!server) throw noServer();
      if (!token || !tokenSource) throw notSignedIn(server); // exit code 3, the same as any command that needs a login
      const me = await ctx.client().authMe({ signal: ctx.signal });
      const user = { id: me.user.id, email: me.user.email, isOwner: me.user.isOwner };
      const scopes = me.token ? me.token.scopes : null;
      ctx.out.result(
        { server, user, authenticatedBy: howJson[tokenSource], scopes },
        [
          `server:         ${server}`,
          `user:           ${user.email}${user.isOwner ? " (owner)" : ""}`,
          `signed in with: ${how[tokenSource]}`,
          `access:         ${scopes ? scopes.join(", ") : "full (browser session)"}`,
        ].join("\n"),
      );
    });
}
