# Notifications

Basecamp tells you when something breaks, so you do not have to be looking. A **channel** is a place a message goes: a Slack, Discord or plain JSON **webhook**, or an **email** list. Each channel says which **events** it wants. A project has its own channels. The server has its own too: they hear the things that belong to no project, and every project's events as well, so one server channel covers every app on the server.

Open the project's **Settings** in the dashboard and find the **Notifications** card, or, for the server's own channels and the email settings, **Settings** and the **Server Notifications** and **Email (SMTP)** cards (owner only). Or use the `notify` commands of `camp`. The API is under `/v1/projects/{project}/notifications` and `/v1/notifications`, and the MCP tools are `list_notification_channels`, `add_notification_channel`, `update_notification_channel`, `remove_notification_channel`, `test_notification_channel`, `list_notification_deliveries`, the same six with `server` in the name for the server's channels, `get_smtp_settings`, `update_smtp_settings`, `test_smtp_settings`, `remove_smtp_settings`, `get_notification_settings` and `update_notification_settings`.

Who may do what:

- **A project's channels:** a project admin or the owner (a token needs the `deploy` scope). Even reading them is the admin's, because a webhook address carries a secret.
- **The server's channels, the email settings and the private-address switch:** the owner.

## The events

| Event | Sent when | Goes to |
|---|---|---|
| `deploy.failed` | a deployment (production or a preview) ends `failed`. The message has the diagnosis's first sentence and the kind (for example `wrong_port`), and links to the deployment | the project's channels and the server's |
| `app.down` | a live production app's health path has failed three checks in a row. The server checks every live production app once a minute, so this is about three minutes after it stopped answering. One message per outage, not one a minute. If the app's container is still running, the server restarts it at that moment, once, and the message says so. **When the app answers again, one recovery message follows** on the same switch. By email, `app.down` is marked high priority | the project's channels and the server's |
| `cron.failed` | a cron job's run ends `failed` (any answer that is not a 2xx, or the app could not be reached) or `timed_out`. A run `skipped` because the last one was still going is not an alert | the project's channels and the server's |
| `domain.misconfigured` | a verified domain's DNS no longer points at this server. **`domain.recovered` follows on the same switch** when it is right again. See [Custom domains](domains.md#the-automatic-checks) | the project's channels and the server's |
| `backup.failed` | a backup's dump or its copy off the server failed. See [Backups](backups.md) | the **server's** channels only |
| `update.waiting` | **Update Automatically** is on and a check found a newer release of Basecamp that has breaking changes, so it was not installed. One message per release. See [Updating from the dashboard](server-admin.md#updating-from-the-dashboard) | the **server's** channels only |
| `disk.high` | the server's disk is 85% full. One message per crossing: it is sent again only after the disk has been below 80%. New builds are refused while less than 10 GB (or a tenth of a smaller disk) is free; the deployment then fails with kind `disk_full` | the **server's** channels only |

Notes:

- A channel hears all seven unless you say otherwise (`--events`). Turning an event off for a channel turns off its recovery message too.
- An app in the middle of a deploy is not checked, so a deploy does not raise `app.down`.
- **To hear about every app with one setting, add a server channel** (`--platform`, or the **Server Notifications** card) with `app.down` on. It covers every project, and the ones you add later. A project channel is for people who should hear about that project only.
- **A deployment stays `live` while its app is down.** `live` says which version serves, not that it answers. The dashboard shows **Down** on the project and the app while the health check fails, and `camp apps list`, `camp apps get`, the API (`downSince` on an app) and the MCP tools say since when.
- **The restart.** Docker restarts a container whose process exits, but a process that hangs never exits. So when an app is found down and its container is still running, the server restarts that container, once per outage. It does not restart it again if that did not help: the message has gone out, and the app needs a look.
- **High priority email.** The `app.down` email carries the headers mail programs use for high priority (`X-Priority`, `Importance`, `Priority`). Outlook, Apple Mail and Thunderbird show it. Gmail ignores them: there, make a filter on the subject `[Basecamp] App down` that marks the message important.
- `backup.failed` belongs to no project (a database belongs to the account), so only a **server** channel hears it. A project channel that has `backup.failed` switched on never receives one. The same goes for `update.waiting` and `disk.high`.
- A message names the project and the app, says what happened and when, and links to the dashboard page about it. Nothing secret is put in a message.

## Add a channel

A webhook:

```sh
camp notify channels add ops --webhook https://hooks.slack.com/services/T000/B000/XXXX --format slack --project shop
printf '%s' "$URL" | camp notify channels add chat --webhook-stdin --format discord --events deploy.failed,app.down --project shop
camp notify channels add pager --webhook-stdin --format json --project shop < webhook-url.txt
```

- `--format` is `slack`, `discord` or `json` (the default). The `json` body is one object: `event`, `id`, `at`, `title`, `summary`, `url`, `project`, `app` and `detail`.
- **Prefer `--webhook-stdin`.** The address of a Slack or Discord webhook is a secret, and a value on the command line stays in your shell history and shows in process lists. The address is stored encrypted and is **write-only**: lists show only its origin and the last four characters.
- The project comes from `--project` (or `CAMP_PROJECT`, or the folder you deployed from).
- A channel's name is unique in its project. A project can have 20 channels, and so can the server.

An email list:

```sh
camp notify channels add team --email dev@example.com,ops@example.com --project shop
```

- Up to 10 addresses, comma separated. Email is refused (exit 11, reason `smtp_not_configured`) until the owner has saved the email settings below.
- Email is plain text, with the subject `[Basecamp] ...`.

The server's own channels use the same commands with `--platform` (owner only):

```sh
printf '%s' "$URL" | camp notify channels add backups --webhook-stdin --format slack --events backup.failed --platform
camp notify channels list --platform
```

In the dashboard: **Add Channel** on the Notifications card. For an agent: `add_notification_channel` (with `project`) or `add_server_notification_channel`. Give the webhook address to a tool only if the person gave it to you; it is a secret.

## Test, change, remove

```sh
camp notify channels test ops --project shop
camp notify channels update ops --events deploy.failed --project shop
camp notify channels update ops --events "" --project shop
camp notify channels update ops --rename pager --project shop
camp notify channels rm ops --project shop --dry-run
camp notify channels rm ops --project shop --yes
```

- `test` sends a message now and says whether it arrived (a test message, not a real event). Always do it after adding a channel.
- `--events` replaces the whole list; an empty list silences the channel without deleting it. `--webhook`, `--webhook-stdin`, `--format` and `--email` change the rest.
- `rm` deletes the channel **and its delivery history**.

## Email settings (the owner)

Email channels send through an SMTP server you provide: your mail provider, or a relay. Basecamp has no mail server of its own, and the settings are the owner's.

```sh
camp notify smtp
printf '%s' "$PW" | camp notify smtp --host mail.example.com --port 587 --tls starttls --user me --password-stdin --from basecamp@example.com
camp notify smtp test --to me@example.com
camp notify smtp rm
```

- `--tls` is `tls` (encrypted from the start, usually port 465), `starttls` (usually 587) or `none` (plain text, usually 25: only on a trusted network). With `tls` or `starttls` the server's certificate is checked like a browser would; there is no way to accept a bad one.
- The password is read from standard input (`--password-stdin`), saved encrypted and **never shown again**. Leave the flag out to keep the saved one. `--no-user` means no sign-in.
- **If the test says the mail server could not be reached**, the server's network probably blocks the port: many hosts (DigitalOcean among them) block outgoing 25, 465 and 587. Use another port your mail provider offers. Resend, for example, also listens on 2465 (`--tls tls`) and 2587 (`--tls starttls`).
- With no flags, `camp notify smtp` shows what is saved. `test` sends one email (to you, or to `--to`) and says whether it worked. `rm` removes the settings: email channels stay but cannot send, and say so in their deliveries.
- A message is one connection and one message, over a relay or provider. Do not use it to deliver mail to the world directly.

In the dashboard: **Settings**, **Email (SMTP)**. For an agent: `get_smtp_settings`, `update_smtp_settings`, `test_smtp_settings`, `remove_smtp_settings`.

**Invites are not emailed**, whatever the email settings say. See [Members and access](members-and-access.md#invite-someone).

## Deliveries: did it arrive

```sh
camp notify deliveries --project shop
camp notify deliveries --platform
```

Shows the most recent 50 deliveries: which event went to which channel, and whether it arrived, with the reason when not.

| Status | Meaning |
|---|---|
| `pending` | waiting to be sent, or to be tried again |
| `sent` | the receiver accepted it (a webhook answered with a 2xx; the mail server took it) |
| `failed` | all three tries failed. The reason is in the delivery (for example `The receiver answered 404.`, `The receiver did not answer within 10 seconds.` or `Email is not set up: the owner has not saved SMTP settings.`) |
| `skipped` | the channel's events were changed before it was sent, and it no longer wanted this one |

A send is tried **three times**: at once, after 30 seconds, and after 5 minutes. A webhook has 10 seconds to answer. Delivery runs on its own timer inside the server, so it never slows a deploy, and a failed notification never fails a deployment.
For an agent: `list_notification_deliveries` (with `project`), `list_server_notification_deliveries`.

## Webhooks to private addresses

A webhook to a loopback, private (`10.x`, `172.16-31.x`, `192.168.x`), link-local or CGNAT address is **refused when it is saved and again when it is sent**, so a project admin cannot aim one at the server's internal services. If your receiver lives on your own network, the owner can allow it:

```sh
camp notify settings
camp notify settings --allow-private-targets
camp notify settings --refuse-private-targets
```

The same switch covers [log drains](log-drains.md#private-addresses). In the dashboard: **Settings**, **Webhooks to private addresses**. For an agent: `get_notification_settings`, `update_notification_settings`. This is the owner's decision: it lets every project admin aim webhooks at the server's own network.

## If a message does not come

1. `camp notify deliveries` for the event. No row at all: the channel did not want that event (`camp notify channels list` shows each channel's events), it did not exist yet, or the event is `backup.failed` and the channel is a project's.
2. A `failed` row names why. `The receiver answered 4xx` is usually a wrong or deleted webhook address: change it with `camp notify channels update <name> --webhook-stdin`. A private-address refusal needs the switch above.
3. `camp notify channels test <name>` sends one now.
4. For email, `camp notify smtp test` first: if it fails, the channel will too.

For other problems, see [Troubleshooting](troubleshooting.md).

## For agents

- `list_notification_channels` shows each channel's events; a webhook address is masked and cannot be read back.
- Do not put a webhook address in a ticket, a log or a file you leave behind.
- Add a channel only when the person asked for one and gave the address. Test it, and say what the test showed.

UNVERIFIED: the commands above were checked against the CLI's parser, and the events, retries and limits were read from the server code (`apps/server/src/notify`). No notification was sent to a real Slack, Discord, JSON receiver or mail server by this guide's author, so the exact look of each format is as the code builds it, not as seen in those products.
