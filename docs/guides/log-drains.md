# Log drains

A log drain sends your apps' logs to a service you already use, so they outlive the server's own log store and sit next to the rest of your logs. Drains belong to the account. The owner and the admins manage them: an admin can name only projects they administer, and only the owner can send every project.

Open **Log Drains** in the dashboard, or use `camp drains`. The API is `/v1/drains`, and the MCP tools are `list_log_drains`, `add_log_drain`, `update_log_drain`, `remove_log_drain` and `test_log_drain`.

## What a drain carries

For each drain you choose:

- **Projects.** Some of them, or every project (now and later; owner only).
- **Sources.** `runtime` (what the app prints), `build` (the build and start log) and `request` (one line per request seen by the proxy). All three by default.
- **Environments.** Production, Preview, or both.

One line has `timestamp`, `source`, `project`, `app`, `environment`, `deploymentId`, and then `stream` and `message` (runtime and build) or `method`, `path`, `status`, `durationMs`, `bytes` (request). Secret values are masked before a line leaves, the same way the log store masks them.

## Where it sends

| Destination | You give | Sent as |
|-------------|----------|---------|
| HTTPS | an `https://` address, a format, optional headers | NDJSON (one JSON line per log line) or one JSON array per delivery; signed |
| Datadog | site, API key | JSON array to `http-intake.logs.<site>/api/v2/logs` |
| Axiom | dataset, API token, optional API host | NDJSON to `/v1/datasets/<dataset>/ingest` |
| Better Stack | ingesting host, source token | JSON array to the source's host |
| Syslog | host, port (default 6514) | RFC 5424 over TLS, octet-counting frames; the server's certificate must be trusted by the system |

> **The Datadog, Axiom and Better Stack presets are not verified.** They follow each service's public ingest documentation but have never been run against a live account, so the request format may be rejected or shown differently than described. The dashboard, the CLI and the test result all say so. After adding one, use **Send test line** (`camp drains test <drain>`) and look for the line in the service before you rely on the drain; an accepted test line only shows the service answered 2xx. HTTPS and syslog are tested end to end.

Keys and header values are encrypted, never shown again, and never in an audit entry. To change them, type the destination again.

```sh
printf '%s' "$DD_API_KEY" | camp drains add datadog --type datadog --site datadoghq.eu --key-stdin
camp drains add archive --type https --url https://logs.example.com/ingest --header "Authorization: Bearer ..." --projects shop --sources runtime,request
camp drains list
camp drains test archive
```

## Check a signature (HTTPS)

An HTTPS drain gets a signing secret when it is made, shown once. Every delivery has `X-Basecamp-Signature: sha256=<hex>`, the HMAC-SHA256 of the raw request body with that secret. Compute it over the bytes you received, compare in constant time, and reject a mismatch:

```js
import { createHmac, timingSafeEqual } from "node:crypto";
const expected = "sha256=" + createHmac("sha256", process.env.DRAIN_SECRET).update(rawBody).digest("hex");
const ok = expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
```

A lost secret cannot be shown again: add a new drain and remove the old one.

## Delivery

Delivery runs inside the server and never waits on a receiver:

- Each drain has its own in-memory buffer, sent every few seconds or when 500 lines are waiting.
- A failed delivery is retried with a growing wait (2 seconds, doubling to 60). A 4xx answer that cannot get better by waiting (a bad request, not a rate limit or a login problem) drops that batch.
- The buffer holds 5000 lines. When the receiver stays down or slow, the oldest lines are thrown away and counted as **dropped**. The drain's page and `camp drains list` show the last success, the last error, lines sent and lines dropped.
- A server restart loses what was waiting in memory. Drains are for streaming, not for an archive: keep the server's own logs if you need a full record.
- Request lines come from the proxy's log. After a metrics-follower restart, up to about a minute of them may be sent twice.

A dead or slow receiver cannot slow the log store or the metrics follower, and a drain failing never fails a deploy.

## Private addresses

An address on a private, loopback or link-local network is refused when you save a drain and again when it sends, with the checked address pinned for the connection. The owner's setting for notification webhooks (`allowPrivateWebhookTargets`) allows them for both webhooks and drains.
