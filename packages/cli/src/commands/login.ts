import { hostname } from "node:os";
import { brand } from "@onenomad/schema/brand";
import { isApprovedLogin } from "@onenomad/schema/routes/auth";
import { assertUsableToken, createClient } from "@onenomad/sdk/client";
import { isNomadApiError, isNomadContractError, isNomadNetworkError, isNomadUnexpectedResponseError } from "@onenomad/sdk/errors";
import type { Command } from "commander";
import open from "open";
import { envNames } from "../config.ts";
import { CliError, exitCodes, usageError } from "../errors.ts";
import type { Context } from "../main.ts";
import { parseServerInput, sendsTokenInClear } from "../server-url.ts";
import { sleep } from "../sleep.ts";

// `camp login`: two ways in.
//   Browser: start a login on the server, show the link and code, wait for a person to approve, receive a token.
//   Token:   verify a token that already exists (an agent's, or CI's) and save it. No browser, no person.
// Either way the token is saved only after the server has accepted it, and it is never printed.

const nd = brand.cliCommand;
const adminCommand = brand.adminCommand;
const MAX_NETWORK_FAILURES = 5;

/** Whether trying to open a browser can possibly show a person something. Pure, so it is tested directly. */
export function canOpenBrowser(env: Record<string, string | undefined>, platform: NodeJS.Platform, stdoutIsTerminal: boolean): boolean {
  if (!stdoutIsTerminal) return false; // piped or captured: an agent or a script, nobody is watching a window
  if (env["CI"]) return false;
  if (env["SSH_CONNECTION"] || env["SSH_TTY"]) return false; // a browser would open on the server, not on the person's machine
  if (platform === "linux" && !env["DISPLAY"] && !env["WAYLAND_DISPLAY"]) return false;
  return true;
}

/** The server picks the link, so it is only opened in the browser when it points back at the server the person named. */
export function sameOrigin(url: string, server: string): boolean {
  try { return new URL(url).origin === new URL(server).origin; } catch { return false; }
}

const readAll = async (stream: NodeJS.ReadableStream): Promise<string> => {
  let text = "";
  for await (const chunk of stream) text += String(chunk);
  return text.trim();
};

const unreachable = (server: string, cause?: string) =>
  new CliError({
    code: "server_unreachable",
    message: `Could not reach a server at ${server}.`,
    hint: `Check the address and that the server is running and reachable from this machine. A server with no domain yet answers on plain http, for example ${nd} login http://203.0.113.7.`,
    exitCode: exitCodes.unreachable,
    detail: { url: server, ...(cause && { cause }) },
  });

/** The health route answers without a login, so it tells us both "is anything there" and "is it this product". */
async function checkServer(ctx: Context, server: string): Promise<void> {
  ctx.out.info(`Checking ${server} ...`);
  try {
    const health = await ctx.client({ anonymous: true, baseUrl: server }).healthGet({ signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]) });
    if (health.status === "degraded") ctx.out.warn(`${server} reports that some of its parts are not working (${Object.entries(health.checks).filter(([, v]) => v === "fail").map(([k]) => k).join(", ") || "see its health page"}). Signing in should still work.`);
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    if (isNomadContractError(e) || isNomadUnexpectedResponseError(e)) {
      throw new CliError({
        code: "server_unreachable",
        message: `${server} answered, but it does not look like a ${brand.productName} server.`,
        hint: "Check the address: it may be another web site, or a proxy in front of the server. Use the address the server's installer printed.",
        exitCode: exitCodes.unreachable,
        detail: { url: server },
      });
    }
    if (isNomadApiError(e)) throw e;
    throw unreachable(server, e instanceof Error ? e.message : undefined);
  }
}

/** Ask the server who this token is. Saves nothing. */
async function whoIs(server: string, token: string, signal: AbortSignal) {
  try {
    return await createClient({ baseUrl: server, token }).authMe({ signal });
  } catch (e) {
    if (isNomadApiError(e) && (e.code === "token_invalid" || e.code === "auth_required" || e.code === "session_expired")) {
      throw new CliError({
        code: "token_invalid",
        message: `${server} did not accept this token.`,
        hint: `Check that it was made for this server, was copied whole, and has not expired or been revoked. On the server, \`${adminCommand} token create --name <name>\` makes a new one; or run \`${nd} login ${server}\` and approve in a browser.`,
        exitCode: exitCodes.notSignedIn,
      });
    }
    if (isNomadNetworkError(e)) throw unreachable(server, e.cause instanceof Error ? e.cause.message : undefined);
    throw e;
  }
}

const describeWho = (me: Awaited<ReturnType<typeof whoIs>>) => ({
  user: { id: me.user.id, email: me.user.email, isOwner: me.user.isOwner },
  scopes: me.token ? me.token.scopes : null,
});
const scopesText = (scopes: string[] | null) => (scopes ? `scopes: ${scopes.join(", ")}` : "full access of a signed-in session");

export default function register(program: Command, ctx: Context): void {
  const command = program
    .command("login")
    .argument("[server-url]", "the server, for example https://deploy.example.com (a bare IP address or localhost means http)")
    .description("Sign in to a server and save the login on this machine")
    .option("--no-browser", "do not try to open a browser; print the link and code instead")
    .option("--token-stdin", "read an access token from standard input and sign in with it (recommended for agents and CI)")
    .addHelpText(
      "after",
      [
        "",
        "Which server: the argument, else --server, else the CAMP_SERVER variable, else the server last signed in to.",
        "",
        "Two ways to sign in:",
        "  Browser (a person is there):",
        `    ${nd} login https://deploy.example.com`,
        "    Prints a link and a short code, opens the browser when it can (not when --no-browser is given, there is no display,",
        "    or output is not a terminal), then waits for someone signed in to the server to approve. The link works on any",
        "    machine. Waits as long as the server allows (10 minutes), then exits 3. Denied exits 4. Ctrl-C exits 130 and saves nothing.",
        "  Token (an agent, CI, or no browser anywhere): signs in with a token that already exists, with no person involved.",
        `    ${nd} login https://deploy.example.com --token-stdin < token-file       (recommended: the token never shows in a process list)`,
        `    CAMP_TOKEN=... ${nd} login https://deploy.example.com                     (the environment variable is the next best)`,
        `    ${nd} login https://deploy.example.com --token <token>                  (the token shows in process lists and shell history; avoid)`,
        `    Make a token on the server itself with \`${adminCommand} token create --name <name>\`.`,
        "",
        "--json: success is one JSON document on stdout with the server, the user and the token's scopes (never the token).",
        "In the browser path, stdout is JSON lines instead, so the link can reach whoever is watching before the wait ends:",
        '  {"event":"verification","data":{"verificationUrl","userCode","expiresInSeconds","intervalSeconds"}}   first, pass this to a person',
        '  {"event":"signed_in","data":{"server","user","scopes"}}, then {"event":"end","data":{"reason":"finished","ok":true}}',
        "On failure the last line is an end event carrying the error. Exit codes: 0 signed in; 2 bad arguments; 3 expired, timed out or token not",
        "accepted; 4 denied by the person; 8 server not reachable or not this product; 9 rate limited; 130 interrupted.",
      ].join("\n"),
    );
  ctx.supportsDryRun(command);

  command.action(async (serverArg: string | undefined, opts: { browser: boolean; tokenStdin?: boolean }) => {
    // 1. Which server. The shell's own order (flag, environment, saved) comes from ctx.config; an argument beats it.
    let server: string;
    if (serverArg) {
      const parsed = parseServerInput(serverArg);
      if (parsed.assumed) ctx.out.info(`No scheme was given, so using ${parsed.assumed.scheme}: ${parsed.assumed.why}.`);
      server = parsed.url;
    } else {
      const configured = ctx.config.server;
      if (!configured) {
        throw usageError("Which server? None was given and none is saved.", `Run \`${nd} login <server-url>\`, for example ${nd} login https://deploy.example.com.`);
      }
      server = configured;
      ctx.out.info(`Using ${server} (from ${ctx.config.serverSource === "config" ? "your last login" : ctx.config.serverSource === "env" ? envNames.server : "--server"}).`);
    }

    // Once per login: this is the moment a person can still choose another address.
    if (sendsTokenInClear(server)) {
      ctx.out.warn(`${server} is plain http, so the token this login saves is sent in clear text on every command, and anyone on the network path can read it. Use an https:// address when the server has one (a server with only an IP address has none until domains arrive); otherwise log in from a network you trust.`);
    }

    // 2. Which way in.
    const flagToken = ctx.flags.token;
    if (opts.tokenStdin && flagToken) throw usageError("Give the token one way: --token-stdin or --token, not both.", "Prefer --token-stdin.");
    let token: string | undefined;
    let tokenFrom = "";
    if (opts.tokenStdin) {
      if (ctx.io.stdin.isTTY) ctx.out.info("Reading the token from standard input. Paste it and press Ctrl-D.");
      token = await readAll(ctx.io.stdin);
      if (!token) throw usageError("--token-stdin was given but standard input was empty.", `Pipe the token in, for example \`${nd} login ${server} --token-stdin < token-file\`.`);
      tokenFrom = "standard input";
    } else if (flagToken) {
      [token, tokenFrom] = [flagToken, "--token"];
    } else if (ctx.io.env[envNames.token]) {
      [token, tokenFrom] = [ctx.io.env[envNames.token], envNames.token];
    }

    if (token) assertUsableToken(token); // before anything is sent; the error never quotes the token

    await checkServer(ctx, server);

    if (ctx.dryRun) {
      return ctx.out.plan({
        dryRun: true,
        summary: token ? `Would check the token from ${tokenFrom} with ${server} and save it.` : `Would start a browser login on ${server}, wait for approval, and save the token.`,
        wouldDo: [{ action: token ? "verify token" : "start browser login", target: server }, { action: "save login", target: ctx.store.path }],
        warnings: [],
      });
    }

    // Token path: verify first, save only what the server accepted.
    if (token) {
      ctx.out.info(`Checking the token from ${tokenFrom} ...`);
      const who = describeWho(await whoIs(server, token, ctx.signal));
      ctx.store.saveServer(server, token);
      return ctx.out.result(
        { server, ...who },
        `Signed in to ${server} as ${who.user.email} (${scopesText(who.scopes)}).\nSaved in ${ctx.store.path}.`,
      );
    }

    // Browser path.
    const nd0 = ctx.client({ anonymous: true, baseUrl: server });
    const started = await nd0.cliLoginStart({ body: { clientName: `${hostname()} (${nd} CLI)`.slice(0, 100) }, signal: ctx.signal });
    const stream = ctx.out.stream();
    const minutes = Math.max(1, Math.round(started.expiresInSeconds / 60));
    stream.event(
      "verification",
      { verificationUrl: started.verificationUrl, userCode: started.userCode, expiresInSeconds: started.expiresInSeconds, intervalSeconds: started.intervalSeconds },
      [
        "Open this link in a browser, sign in if asked, and approve the request:",
        `  ${started.verificationUrl}`,
        `The page should show the code ${started.userCode}. If it shows a different code, do not approve it.`,
        `This waits up to ${minutes} minute${minutes === 1 ? "" : "s"}. Press Ctrl-C to cancel.`,
      ].join("\n"),
    );
    if (!sameOrigin(started.verificationUrl, server)) {
      ctx.out.warn(`Not opening the link: it is not on ${server}. Open it only if you trust that address.`);
    } else if (opts.browser && canOpenBrowser(ctx.io.env, ctx.platform, Boolean(ctx.io.stdout.isTTY))) {
      try {
        const child = await open(started.verificationUrl);
        child.once("error", () => {}); // a missing opener (no xdg-open) must not crash the wait
        ctx.out.info("Opened your browser.");
      } catch {
        ctx.out.info("Could not open a browser; use the link above.");
      }
    }
    ctx.out.info("Waiting for approval ...");

    const deadline = ctx.now().getTime() + started.expiresInSeconds * 1000;
    const interval = started.intervalSeconds * 1000;
    let wait = interval;
    let networkFailures = 0;
    const timedOut = () =>
      new CliError({
        code: "session_expired",
        message: "The login was not approved in time.",
        hint: `Run \`${nd} login ${server}\` again and approve it within ${minutes} minute${minutes === 1 ? "" : "s"}. An agent with no person to approve should use a token instead: see \`${nd} login --help\`.`,
        exitCode: exitCodes.notSignedIn,
      });
    for (;;) {
      const remaining = deadline - ctx.now().getTime();
      if (remaining <= 0) throw timedOut();
      await sleep(Math.min(wait, remaining), ctx.signal);
      ctx.signal.throwIfAborted();
      if (ctx.now().getTime() >= deadline) throw timedOut();
      wait = interval;
      let result;
      try {
        result = await nd0.cliLoginPoll({ body: { deviceCode: started.deviceCode }, signal: ctx.signal });
        networkFailures = 0;
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        if (isNomadApiError(e) && e.code === "rate_limited") {
          wait = Math.max(interval, (e.detailFor("rate_limited")?.retryAfterSeconds ?? 0) * 1000);
          ctx.out.debug(`The server asked to wait ${wait / 1000} s.`);
          continue;
        }
        if (isNomadNetworkError(e) && ++networkFailures < MAX_NETWORK_FAILURES) continue;
        if (isNomadNetworkError(e)) throw unreachable(server, e.cause instanceof Error ? e.cause.message : undefined);
        throw e;
      }
      if (result.status === "pending") continue;
      if (result.status === "denied") {
        throw new CliError({
          code: "forbidden",
          message: "The login was denied in the browser.",
          hint: `If that was a mistake, run \`${nd} login ${server}\` again and approve it.`,
          exitCode: exitCodes.forbidden,
        });
      }
      if (result.status === "expired") {
        throw new CliError({
          code: "session_expired",
          message: "The login request expired, or the server was restarted.",
          hint: `Start again with \`${nd} login ${server}\`.`,
          exitCode: exitCodes.notSignedIn,
        });
      }
      if (!isApprovedLogin(result)) {
        // A status a newer server added: this client cannot know what it means, so it is not a login.
        throw new CliError({
          code: "unexpected_error",
          message: `The server answered the login with a status this version does not know ("${result.status}"), so no login was saved.`,
          hint: `Update ${nd}, or start again with \`${nd} login ${server}\`.`,
          exitCode: exitCodes.unexpected,
        });
      }
      // Approved: the secret arrives once, so save it before anything else can go wrong.
      const secret = result.token.secret;
      ctx.store.saveServer(server, secret);
      let who;
      try {
        who = describeWho(await whoIs(server, secret, ctx.signal));
      } catch (e) {
        ctx.out.warn(`The login was saved in ${ctx.store.path}, but the server could not confirm it just now. Run \`${nd} whoami\` to check.`);
        throw e;
      }
      stream.event(
        "signed_in",
        { server, ...who },
        `Signed in to ${server} as ${who.user.email} (${scopesText(who.scopes)}).\nSaved in ${ctx.store.path}.`,
      );
      return stream.end("finished");
    }
  });
}
