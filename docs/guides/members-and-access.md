# Members and access

Who may do what on a server is decided in three places: the person's **role**, the **scopes** of the token they use (a token is a sign-in for an agent or a script), and the **projects** that token is limited to. A token can never do more than the person it belongs to.

There is one **owner**, made when the server is set up. Everyone else is invited, and has a role on each project they are in. A person sees only the projects they are a member of.

Where to look:

- **People on a project:** the dashboard's **Members** page of the project (`/projects/<project>/members`), or the `members` and `invites` commands of `camp`.
- **Everyone on the server (owner):** **Settings**, the **Users** card, or the `users` commands.
- **Your own tokens, password, sessions and two-factor sign-in:** **Account** (click your email at the foot of the sidebar), and `/account/tokens`; the `tokens` commands.
- The API is under `/v1/projects/{project}/members`, `/v1/invites`, `/v1/users` and `/v1/tokens`. The MCP tools are `list_members`, `set_member_role`, `remove_member`, `create_invite`, `list_invites`, `revoke_invite`, `list_users` and `remove_user`. **There is no MCP tool for tokens, on purpose**: an agent that could make or widen tokens would defeat the scopes it was given.

## The roles

A role belongs to one person on one project. The same person can be an admin of one project and a viewer of another.

| Role | What it is for |
|---|---|
| **Viewer** | See the project: apps, deployments, logs, domains, usage and request figures, flags, firewall rules, who else is in it. Change nothing. A viewer does not see variables. |
| **Developer** | Everything a viewer does, and deploy, cancel and redeploy, roll back, change an app's settings, set variables, run cron jobs, remove previews, change flags, connect and disconnect the databases and buckets their projects already use, and upload to buckets. Not people, domains, or deleting. A developer can replace a secret variable without seeing it, but cannot read or delete one that already exists. |
| **Admin** | Everything a developer does, and create and delete apps, change the project's settings and protection, domains, the firewall, rolling-release settings, notification channels and log drains for the project, who is in the project, the app's cron secret and flags token, delete bucket objects, restore a database, and delete the project. |
| **Owner** | Everything, on every project, and the things that belong to the whole server: create projects, create and delete databases and buckets, shared variables, backups, DNS connections, email settings and the server's own notification channels, the server's doctor and usage, GitHub's connection, and everyone's users and tokens. |

The table follows the role each route needs in `apps/server/src/auth/authorize.ts`. Where a guide says "a project admin or the owner", it means this.

Rules about changing people:

- The owner can give any role. An admin can give **developer or viewer only**, and can change or remove only developers and viewers. Anything that makes, changes or removes an **admin** is the owner's.
- The owner cannot be removed (`camp users rm alice@example.com --yes` exits 11, reason `owner_not_removable`).
- A change applies from the person's **next request**. Their sessions and their other projects are not touched.

## Invite someone

```sh
camp invites create alice@example.com --project shop --role developer
camp invites create bob@example.com --on shop=viewer --on blog=developer
camp invites list
camp invites revoke inv_0123456789abcdefghjkmnpqrs
```

- Give the project and role with `--project` and `--role`, or with one or more `--on <project>=<role>`. The first form needs `--project` to name a project.
- **Nothing is emailed.** The link is printed once, in the output (in `--json`, the `link` field), and cannot be shown again. Send it to the person yourself. The server's email settings ([Notifications](notifications.md)) are for notification channels, not for invites.
- A link works **once** and expires in **7 days**. A used, revoked or expired link says only that it is invalid.
- The person opens the link, chooses a password, and is signed in with only the projects they were invited to. If the email already has a login on this server, the link asks for that login's password (and its two-factor code, if it has one) and adds the projects to it.
- The owner may invite to any project as any role. An admin may invite only to projects they administer, as developer or viewer. `camp invites list` shows the invites you may manage, never their links.
- A token needs the elevated scope `members:manage` for all of this.

In the dashboard: the project's **Members** page, **Invite**. It shows the link once, with a copy button. For an agent: `create_invite` (the link is in the structured result only, never in the text), `list_invites`, `revoke_invite`. Add `--dry-run` (or `dry_run`) to see what would happen.

## Change a role, remove someone

```sh
camp members list --project shop
camp members set alice@example.com admin --project shop
camp members rm alice@example.com --project shop --dry-run
camp members rm alice@example.com --project shop --yes
```

Any member may list. `set` and `rm` need a project admin or the owner (a token: `members:manage`), within the rules above. A terminal asks you to type the email before removing; with no terminal or with `--json` it needs `--yes`. Removing someone from a project does not delete their login. A token of theirs that is limited to that project grants nothing from then on, and the invites they made for it that nobody has used yet stop working (the same when an admin is made a developer or viewer), so nobody comes back through a link they left behind.

In the dashboard: the project's **Members** page, the menu on a row. For an agent: `set_member_role`, `remove_member` (call it with `dry_run` first).

## Everyone on the server

The owner can see every login with its projects and roles, and remove one.

```sh
camp users list
camp users rm alice@example.com --dry-run
camp users rm alice@example.com --yes
```

Removing a user signs them out everywhere, stops their tokens at once, takes them out of every project, and ends the invites they made that nobody has used yet. What they did stays in the [audit log](observability.md#the-audit-log). A token needs `members:manage` and must not be limited to projects. In the dashboard: **Settings**, **Users**. For an agent: `list_users`, `remove_user`.

**A person who lost their authenticator app and recovery codes** can have two-factor sign-in turned off by the owner: **Settings**, **Users**, the person's menu, **Reset Two-Factor** (a signed-in browser only; no token, CLI command or MCP tool can do it). Their tokens keep working. If the owner is the one locked out, run `sudo camp-admin user reset-two-factor <email>` on the server (see [Server administration](server-admin.md)). Until two-factor is turned on again from **Account**, the password alone signs in.

## Your own account

Under **Account** in the dashboard: change your password, see and end your other sessions, and turn two-factor sign-in on (an authenticator app, with recovery codes). These are for a signed-in person only; there is no CLI command or MCP tool for them. Sign-in is rate limited: a wrong password too often answers `rate_limited`, and wrong two-factor codes lock that account's two-factor sign-in for a while (`two_factor_locked`).

## Access tokens

A token lets something other than your browser use the server as you: an AI agent, the `camp` command on a CI server, or your own script. It is a long string that starts with `camp_`, sent as `Authorization: Bearer <token>`. **It is shown once, when it is made.** Only its fingerprint is stored, so a lost token is replaced, not recovered. Everything a token does is recorded under its name.

Signing in with `camp login` on your own computer does not need you to make a token: you approve the login in a browser, and the CLI saves one. A token is for places with no person to approve.

### Make one

In the dashboard: **Account**, **Access Tokens**, **Create Token** (or open `/account/tokens?new=1`). You give a name, choose all projects or some, tick scopes, and choose when it expires (never, 7, 30 or 90 days). The secret is shown once, with a copy button.

With the CLI:

```sh
camp tokens create --name ci --scope deploy --scope logs:read --expires 30d
camp tokens create --name agent --for-project my-site --json
camp tokens list
camp tokens list --everyone
camp tokens revoke tok_0123456789abcdefghjkmnpqrs --dry-run
camp tokens revoke tok_0123456789abcdefghjkmnpqrs
```

- `--scope` is repeated or comma separated. With none, the token gets the three default scopes.
- `--for-project` limits it to a project (repeat for several). `--expires` takes `30d` or a date such as `2027-03-01`. The default is never.
- A browser session may always make, list and revoke tokens. A CLI token needs the elevated scope `tokens:manage`, and can create only tokens that hold **no more than it does** (its scopes, its projects and its expiry), and can list and revoke only its own person's tokens.
- `camp tokens list --everyone` is the owner's list of every token on the server with whose it is, from a browser session (not a token).
- Revoking is immediate, and safe to repeat. `camp logout` revokes the token the CLI is using.
- Revoking a token also revokes every token **it created** (and the ones those created), so a leaked token with `tokens:manage` leaves nothing behind. That includes tokens made with `camp tokens create`: they end when the CLI's own token is revoked or you run `camp logout`. Make a token that must outlive your CLI login in the dashboard.

On the server itself, anyone who controls Docker there (root) can make a token for the owner that has the default scopes only, with no sign-in:

```sh
sudo camp-admin token create --name mcp-agent --json
```

The secret is in the `secret` field of the output; capture it into a variable instead of printing it (the install guide shows how, in [section 6.2](../agents/INSTALL.md#62-make-your-token)). It needs setup to be finished first (exit 3 otherwise), and the audit log records it as made from the server. For any elevated scope, the owner makes the token in the dashboard.

### Scopes

Three scopes are on by default. The rest are **elevated**: they are off unless you turn them on, because they can remove data or reveal secrets.

| Scope | Default | What it allows |
|---|---|---|
| `deploy` | yes | Create projects and apps, deploy, cancel, change an app's settings, set variables, and manage cron jobs, databases, buckets, firewall, notification channels, log drains and the other everyday changes. Most state-changing routes need this. |
| `logs:read` | yes | Read build output and runtime logs. Without it, the last log lines of a failed deployment are hidden. |
| `rollback` | yes | Switch traffic back to an earlier version. |
| `delete` | no | Delete projects, apps, databases, buckets, bucket objects and backups. Cannot be undone. |
| `domains` | no | Add, verify, change and remove custom domains, and DNS connections and records. |
| `secrets:read` | no | See secret variable values, database passwords, bucket keys, and the flags token; turn a database's public access on. |
| `tokens:manage` | no | Make, list and revoke tokens, never with more access than this one has. |
| `audit:read` | no | Read the audit log. |
| `members:manage` | no | Invite people, change roles and remove members, within what the person behind the token may manage. |
| `flags:read` | no | See feature flags and what they serve. |
| `flags:write` | no | Create flags and change them (and read them). |

A scope also raises the role it needs. A token with `delete`, `domains`, `secrets:read`, `audit:read` or `members:manage` works only if the person behind it is an **admin** of the project (or the owner), whatever the scope list says. A developer's token with `delete` still cannot delete. This is checked in `scopeRoleFloor` in `authorize.ts`.

A token limited to some projects cannot do anything that is not about one of them, and cannot create projects. That holds for the owner's tokens too: such a token reaches only the databases and buckets connected to its projects, does not list GitHub's repositories or manage log drains, and makes no DNS records.

### What a refusal looks like

| You see | It means | What to do |
|---|---|---|
| `auth_required` or `token_invalid` (exit 3) | no token, or it is mistyped, revoked or expired | make a new one |
| `missing_scope`, with the scope's name (exit 4) | the token lacks that scope | the owner adds the scope by making a new token; an agent should stop and report this, not retry |
| `forbidden`, reason `role_too_low` (exit 4) | the person's role on the project is too low | ask a project admin or the owner to change the role, or to do it |
| `forbidden`, reason `owner_only` (exit 4) | only the owner may | ask the owner |
| `forbidden`, reason `person_only` (exit 4) | a signed-in person must do it; tokens cannot | do it in the dashboard |
| `forbidden`, reason `token_project_limit` or `token_needs_all_projects` (exit 4) | the token is limited to other projects, or the action is not about one project | make a token that includes the project, or has no project limit |
| `not_found` (exit 5) | the thing does not exist, **or you are not a member of its project**. The server does not say which, so it does not reveal what exists | check the name; ask to be added |

More on every code: [Troubleshooting](troubleshooting.md#reading-an-error).

## The MCP token

An AI agent connects over MCP with a token, and everything above applies to it: its scopes, its projects and the person behind it decide what the tools can do. Give each agent its **own** token, with the fewest scopes, a project list if the work allows, and an expiry (`--expires 30d`), so the audit log says which agent did what and one can be revoked alone. Do not hand an agent `delete`, `tokens:manage` or `secrets:read` unless the job needs it: a token that can read secrets can put them in the agent's context.

The steps to make that token, put it in a client's configuration and check the connection are in [Connect an AI agent over MCP](../agents/MCP.md): [make a token for the agent](../agents/MCP.md#2-make-a-token-for-the-agent), and [security](../agents/MCP.md#6-security). `camp mcp` on the person's own machine uses the saved login instead of a token in a file.

To rotate a token: make a new one, change the client, then revoke the old one. A token that was pasted where it should not have been is revoked at once, not rotated later.

## For agents

- Call `whoami` (MCP) or `camp whoami --json` first: it shows who you act as and your scopes. It never shows the token.
- A `missing_scope` or `forbidden` is a decision by a person, not a fault. Stop and tell the person what is needed (the error names the scope or the role). Do not retry, and do not look for another route to the same result.
- Invite links and tokens are secrets. Hand a link to the person it is for, once. Do not write one into a log, a ticket or a file you leave behind.
- Use `--dry-run` (or `dry_run`) before removing a member or a user.

UNVERIFIED: the commands above were checked against the CLI's parser, and the roles, scopes and refusals were read from the route registry and `authorize.ts`. None of it was run against a live server by this guide's author: the invite link flow, the 7 day expiry, the two-factor reset and the rate limits are as the code and the help text say.
