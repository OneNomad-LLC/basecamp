# Backups

The server backs itself up every day. Backups are the owner's: only the owner can list, take, delete or set them up (a token needs the `deploy` scope, and `delete` to delete one). Restoring a single database is also open to a project admin of a connected project.

Open **Settings** in the dashboard and find the **Backups** card, or use `camp backups`. The API is under `/v1/backups`, and the MCP tools are `list_backups`, `get_backup`, `run_backup`, `delete_backup`, `get_backup_settings`, `update_backup_settings`, `test_backup_target` and `restore_database`.

## What is backed up

| What | Kind | How | Kept |
|---|---|---|---|
| the platform's own database (projects, apps, variables, domains, tokens, the audit log) | `platform` | one dump per backup | 7 daily and 4 weekly, by default |
| each Postgres database | `service` | one dump per backup | the same |
| the files of every bucket | `buckets` | one mirror, updated in place | the latest state only |
| the uploaded source of apps that are live from a folder | `sources` | one mirror, updated in place, up to 1 GiB in all | the live version's |

**Not backed up:**

- **Redis (Valkey) data.** It is a cache or a queue, rebuilt by the app. A restore starts it empty.
- **The install key file.** It is the one file that opens every secret the server stores (variables, database passwords, bucket keys). A backup next to its key would be one theft, so no backup holds it. You keep it yourself: see [Keep the key](#keep-the-key).
- Build caches and images (rebuilt), apps' logs, and files an app writes to its own disk outside a bucket or a database.
- An app deployed from GitHub has no source in the backup; a restore fetches its commit again.

Because buckets and sources are one copy each, **a file deleted by mistake is gone from the backup after the next daily run**. The database dumps keep history; the storage does not. A source over the 1 GiB cap is named in `sources/sources.json`, and that app has to be deployed again from its folder after a restore.

## Schedule and retention

```sh
camp backups settings
camp backups settings --daily-at 04:30 --keep-daily 14 --keep-weekly 8
```

With no flags the command shows the settings. The daily backup runs at `--daily-at` in **server time** (03:00 by default), once a day, even across restarts. A server that was off at that time runs the missed day once when it starts: one catch-up, not one per missed day.

Retention applies to each target on its own: it keeps the newest backup of each of the last `--keep-daily` days that have one (1 to 60), then, from what is left, the newest of each of the last `--keep-weekly` weeks (0 to 52). Days and weeks are counted in UTC, and a week starts on Monday. The newest backup is never removed. A failed backup row is dropped after a week.

In the dashboard: **Settings**, **Backups**, the daily time and how many are kept. For an agent: `get_backup_settings` and `update_backup_settings`.

## Take one now, list, inspect

```sh
camp backups run
camp backups run platform
camp backups run shop/main
camp backups list
camp backups list --kind service --status failed
camp backups get bak_...
```

`run` with no target backs up everything: the platform's database, every running Postgres database, and the storage and sources if there are any. A target can be `platform`, `buckets`, `sources`, or a database as `project/database`. It answers at once with each backup `running`; read it with `backups get` until it is `succeeded` or `failed` (a few seconds for a small database). A target that already has one running gets that one back instead of a second.

`get` says when the backup ran, how big it is, where the file is (under the server's data folder, in `backups/<kind>/`) and whether the off-server copy worked. A failed backup, or a failed copy off the server, also raises a `backup.failed` event that a notification channel can pick up; the local file stays whatever happens.

`camp backups list` takes `--kind` (`platform` or `service`), `--service svc_...` for one database's own, and `--status`. In the dashboard: **Settings**, **Backups**, **Back Up Now** and the list below it; each database's page also lists its own backups.

## A copy off the server

A backup on the machine that dies is not a backup. Give the server an S3-compatible bucket from any provider (path-style addressing). The secret key goes in on standard input, never as a flag, so it stays out of shell history:

```sh
printf '%s' "$S3_SECRET" | camp backups settings --s3-endpoint https://s3.example.com --s3-region us-east-1 --s3-bucket my-backups --s3-access-key AKIAEXAMPLE --s3-secret-stdin --s3-prefix nomad/server-one
camp backups test-target
camp backups settings --no-s3
```

- `test-target` writes a small object to the bucket and deletes it again, to check the endpoint, region, bucket and keys. It answers "ok" or says what went wrong.
- The secret key is saved encrypted and never shown again. Leave `--s3-secret-stdin` out to keep the saved one when you change another field.
- From then on every backup is copied after it is taken: the dumps as files under `<prefix>/platform/` and `<prefix>/service/`, and the storage and sources as a mirror under `<prefix>/buckets/` and `<prefix>/sources/` (new and changed files go up, deleted ones are deleted, a list of what is there is written last, so a run that stops half way is repeated, not trusted). The prefix lets one bucket serve several servers.
- A bucket that stops answering marks that backup's copy `failed` and raises `backup.failed`. The next run catches up.
- `backups rm` removes a backup's local file and its record. **The copy in the off-server bucket is left**; that bucket's own rules (lifecycle, expiry) own it.
- Mirrors upload one file at a time, which suits a normal size. A storage that holds many GiB will be slow to copy.

In the dashboard: **Settings**, **Backups**, **Copy to another server**: endpoint, region, bucket, access key ID, secret access key, folder in the bucket, and a test button. For an agent: `update_backup_settings` with `off_server`, then `test_backup_target`.

## Keep the key

The key file is `/var/lib/nomad/secrets/secret.key` on the server. Without it a backup restores the database but every secret in it stays unreadable. Export it once, on the server, and keep the copy **off the server**, in a password manager or on another machine you control:

```sh
sudo camp-admin key export > "$HOME/nomad-install-key.txt"
chmod 600 "$HOME/nomad-install-key.txt"
```

It prints one line of base64 and a warning, and writes an audit entry. Never paste it into a chat or a ticket. Do this before you need it.

There is an optional second copy inside the off-server backup, locked with a passphrase you choose, **off by default** (`camp-admin key offsite enable --passphrase-stdin`). Anyone who gets the bucket and guesses the passphrase can read every secret on the server, so turn it on only if you accept that, and use a long passphrase kept somewhere else.

## Restore one database

```sh
camp backups list --service svc_...
camp db restore main --backup bak_... --dry-run
camp db restore main --backup bak_... --yes
```

**What a restore replaces.** The dump's tables, data and other objects replace the ones in the database that have the same names, in **one transaction**: if anything fails, nothing changes. Data written since the backup is lost for the tables the backup has. Tables the dump does not have stay as they are. Connected apps keep running; a connection that holds a lock the restore needs makes it wait up to 30 seconds, then it fails and nothing changes. A Postgres restore needs a server of the same major version as the dump, or newer.

The CLI always asks the server for a dry run first. The dry run refuses a backup that cannot be restored and says what would be replaced. At a terminal you then type the database's name to confirm; with no terminal it needs `--yes`. The restore needs the owner or a project admin of a connected project (a token: the `delete` scope, because a restore overwrites data).

Take a backup first (`camp backups run shop/main`) if the data as it is now might matter. In the dashboard: the database's page, **Backups**, the row's menu, **Restore**. For an agent: `list_backups` with `database`, then `restore_database` with `dry_run` first. Only Postgres databases can be restored; Redis has no backups.

## Restore the whole server

When the old server is gone, `camp-admin restore` brings a new one back from a backup set (a folder, or the off-server bucket) and the key file. It restores the platform database, every Postgres database, the storage, and the uploaded sources, then queues a build of every app that was live. It refuses a server that is already set up, unless you pass `--force`, which replaces everything. It is run on the server, not through the API, and not by an agent without the owner's say.

```sh
sudo camp-admin restore --from /var/lib/nomad/restore-from --key-file /secrets/old-key.txt
```

Follow the full steps, the order they run in, and what still needs a person (DNS, GitHub App webhook) in [section 12 of the install guide](../agents/INSTALL.md). A restored server needs the **same version** of Basecamp as the old one.

## Check that it works

A backup you have never restored is a hope. Once, after you set it up:

1. `camp backups run`, then `camp backups list` until each is `succeeded`, and the off-server column says `uploaded`.
2. `camp backups test-target` says ok.
3. Run `camp db restore <database> --backup <id> --dry-run` for one database and read what it says. It changes nothing.
4. Keep the key file somewhere that is not this server.

UNVERIFIED: the commands above were checked against the CLI's parser and the route, tool and server code, not run on a live server by this guide's author. The whole-server restore was not run for this guide.
