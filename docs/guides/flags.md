# Feature flags

A flag is a value your app asks for by name: `new-checkout` is on, a banner says "Sale", a limit is 50. You change it in the dashboard (or with `camp flags`) and apps see the change within a few seconds, with no deploy. This guide covers making a flag, reading it from a Next.js app, and what happens when something goes wrong. Flags are Basecamp's own, not Vercel's: code that uses `@vercel/flags` or the Flags SDK needs the changes below.

## Make a flag

In the dashboard, open **Flags** (the account page lists every project's flags; a project's own **Flags** tab lists its flags) and choose **Create Flag**.

- **Slug.** What your code asks for: `new-checkout`. Lowercase letters, digits, dashes and underscores. It cannot change.
- **Project.** A flag belongs to one project, and every app of the project can read it.
- **Type.** Boolean, string, number or JSON. A boolean flag has the variants `on` (true) and `off` (false). The other types need variants you name, each with a value: `small` is 10, `large` is 100.
- **Environments.** Each flag has its own settings in Production and in Preview, and a new flag is off in both. A preview deploy reads the Preview settings.

On the flag's page, for each environment:

1. **On or off.** Off serves one fixed variant to everyone and ignores everything below.
2. **Rules.** Tried in order, the first match decides: `plan` is one of `pro, team` serve `on`; `appVersion` is above `2.0.0` serve `on`. Operators are is, is not, is one of, contains, starts with, greater than, less than, and three version comparisons. A caller whose context lacks the attribute matches nothing (except under "is not").
3. **Rollout.** After the rules, split callers by percentage: 50% `on`, 50% `off`. Each caller is put in a share by a hash of the flag and one attribute of the context (`userId` by default), so the same user always gets the same answer, and raising the share of the variant listed first (10% to 20%) keeps everyone who had it. A caller without that attribute gets the "otherwise" value.
4. **Evaluate for a context.** Type a context such as `{"userId": "u_42", "plan": "pro"}` and see which variant it gets and why (the flag is off, a rule matched, the rollout, or the fallthrough). This asks the server and uses the saved settings.

## Read it from an app

```sh
pnpm add @onenomad/flags
```

Basecamp puts two variables into the app at every deploy, so there is nothing to configure:

- `CAMP_FLAGS_URL`: where to read the definitions (the server's own address, for the app's environment).
- `CAMP_FLAGS_TOKEN`: a read-only token for this app in this environment. It can read the project's flag definitions and nothing else. It is masked like a secret in build logs, and an app variable of the same name overrides it.

The variables arrive with the app's next deploy after you add the SDK. They are runtime-only: a build does not see them, so read flags when a request runs, not while `next build` runs.

### Next.js

```ts
// lib/flags.ts
import { createFlags } from "@onenomad/flags";

// One client for the whole server process: it keeps the definitions and refreshes them every five seconds.
export const flags = createFlags();
```

```tsx
// app/checkout/page.tsx  (a server component)
import { cookies } from "next/headers";
import { flags } from "@/lib/flags";

export const dynamic = "force-dynamic"; // read the flag on each request, not once at build time

export default async function Checkout() {
  const userId = (await cookies()).get("uid")?.value ?? "anonymous";
  const newCheckout = await flags.get("new-checkout", { userId, plan: "pro" }, false);
  return newCheckout ? <NewCheckout /> : <OldCheckout />;
}
```

```ts
// A route handler or a server action works the same way.
const limit = await flags.get("upload-limit-mb", { userId }, 10); // a number flag
const banner = await flags.get("banner", {}, ""); // a string flag
const theme = await flags.get("theme", { userId }, { accent: "blue" }); // a JSON flag
```

`flags.get(slug, context, fallback)` returns the flag's value for the context, typed as the fallback is. The context is flat: text, numbers, true or false. Put in it whatever your rules and rollout look at (`userId`, `plan`, `appVersion`, `country`).

Use flags on the server. The token is a secret to the app, so keep it out of code that reaches the browser (a `NEXT_PUBLIC_` variable, or a client component): evaluate on the server and pass the result down.

## When something goes wrong

The SDK evaluates in your app with the same code the server uses, so a flag read is a local calculation, not a network call.

- **The server cannot be reached.** The app keeps answering from the last definitions it received. Nothing is lost: flags stay as they were until the server is back, and the SDK picks up changes at its next refresh.
- **It has never reached the server** (just started, wrong address, bad token). `get` waits for the first answer for at most three seconds and then returns your fallback. Pick fallbacks that are safe: the old behaviour, a feature off.
- **The flag does not exist, was archived, or is of another type than your fallback** (a string flag asked for as a boolean). `get` returns your fallback.
- **The token was rotated.** Rotating makes the old token stop working at once; the running app keeps its last definitions. Deploy the app so it receives the new token.

`createFlags({ onError })` tells you about every failed refresh, for a log line. `refreshMs`, `timeoutMs`, `url` and `token` can be set to read from somewhere other than the environment, which is how you read flags from your laptop: reveal an app's token on the project's Flags tab, and run with `CAMP_FLAGS_URL` and `CAMP_FLAGS_TOKEN` set.

## From the command line and agents

`camp flags` does everything the dashboard does (list, create, get, set, rule, rollout, archive, eval) and the MCP server has the same tools, so an agent can turn a flag on, add a rule or ask what a context gets. Every change is in the audit log with who made it.

## Limits

200 flags per project, 20 variants per flag, 50 rules per environment. A flag read in an app costs no request to the server after the first load; the app asks for changes about every five seconds and the server answers "unchanged" when nothing moved. There are no per-flag metrics or experiments: a flag says what to serve, and measuring the result is up to the app.
