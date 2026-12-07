# Databases

A database is a Postgres or a Redis-compatible store that runs in its own container on your server, with its own disk volume, on a private network. Apps connect to it with a connection string that Basecamp puts in their environment. Databases belong to the **account**, not to a project: one database can be connected to apps in several projects, and an app can have several databases.

Open **Storage** in the dashboard, or use `camp db`. The API is under `/v1/storage/services`, and the MCP tools are `list_databases`, `get_database`, `create_database`, `update_database`, `attach_database`, `detach_database`, `restart_database` and `delete_database`.

Who may do what:

- **Create, change memory, restart, delete, public access:** the owner. A token needs the `deploy` scope, `delete` to delete, and `secrets:read` too for public access.
- **Connect and disconnect an app:** a developer of the app's project (a token: `deploy`). The owner connects any database; anyone else connects only one that is already connected to a project they belong to, so the first connection of a new database is the owner's.
- **See the connection string:** the owner, a project admin of a connected project, or a token with `secrets:read`. For anyone else `connection` is null.
- **Restore from a backup:** the owner or a project admin of a connected project (a token: `delete`). See [Backups](backups.md).

## Create a database

```sh
camp db create main
camp db create analytics --major 17 --memory 512
camp db create sessions --kind redis
camp db create main --dry-run
```

- `--kind` is `postgres` (the default) or `redis`.
- `--major` is the major version: Postgres 16, 17 or 18 (default 18). Redis has one, 9. **Redis runs Valkey 9**, the open-source fork of Redis. It speaks the same protocol, so any Redis client works, and it reports itself as Redis 7.2.
- `--memory` is the container's memory limit in MiB, from 128 to 16384. The default is 256 for Postgres and 128 for Redis.
- The name is also the database's host name on the private network (the slug made from it). It is unique in the account. An account can have 50 databases.

The answer comes at once with the status `creating`. Run `camp db get main` or `camp db list` until it says `running`. A `failed` database says why; `camp db restart main` tries again. The first database of a version pulls an image, which takes longer.

In the dashboard: **Storage**, then **Create Storage**, pick Postgres or Valkey, give it a name. For an agent: `create_database` with `kind`, `name` and optionally `version`, `memory_mb` and `extensions`.

### pgvector

```sh
camp db create embeddings --extension vector
camp db create embeddings --major 17 --extension vector
```

A Postgres created with `--extension vector` (the **pgvector** box in the dashboard, `extensions: ["vector"]` in the API and `create_database`) runs the official pgvector image for its major instead of the plain one, and the `vector` extension already exists in its database. An app can use the `vector` type at once, and a migration that runs `CREATE EXTENSION IF NOT EXISTS vector` (what Prisma, Rails and Django write) passes. A bare `CREATE EXTENSION vector` fails with "already exists": add `IF NOT EXISTS` to it. `vector` is the only extension offered, and only for Postgres.

The extension is chosen when the database is created and cannot be added to or removed from it later: the two images sort text differently, and moving a database's data from one to the other could corrupt its indexes. To move a plain database to pgvector, create a new one with `--extension vector`, then load your data into it (`pg_dump` from the old one, `pg_restore` into the new). Backups of a pgvector database are taken and restored with its own image. `camp db get` and `camp db list` show the extension, and the API's `extensions` field lists it (empty for a plain database).

## Connect it to an app

```sh
camp db attach main --app web --project shop
camp db attach analytics --app web --project shop --as ANALYTICS_URL --environments production
camp db attach main --app web --project shop --not-secret
```

Give the app by id, or by slug with `--project`. The app gets the connection string as `DATABASE_URL` (Postgres) or `REDIS_URL` (Redis), or the name you give with `--as`. Things to know:

- **It reaches the app with the next deploy.** Deploy the app again (`camp deploy`, or a push) and the new version has it.
- It is a **secret** variable, and only the running container gets it, never a build. `--not-secret` makes it a plain variable. `--environments` limits it to `production`, `preview` or both (the default).
- A variable you set yourself with the same name wins over the platform's.
- **Previews share the production database.** A preview deployment gets the same string and writes to the same data. Do not run destructive tests in a preview, or attach a second database under another name with `--as` and read that variable in the preview.
- The host in the string is the database's name on the private network, so it works only from apps on the same server.

Take it away again with:

```sh
camp db detach main --app web --project shop
```

The variable goes from the next deploy. The data stays in the database. In the dashboard: the database's page, **Connected Projects**, **Connect Project**, and **Disconnect** in a row's menu. For an agent: `attach_database` and `detach_database`.

## The variables an app gets

| Database | Variable | What it holds |
|---|---|---|
| Postgres | `DATABASE_URL` | `postgresql://user:password@host:5432/database` |
| Redis (Valkey) | `REDIS_URL` | `redis://user:password@host:6379` |

The real strings are shown by `camp db get main` (to those who may read secrets) and on the database's page under **Connection**, with copy buttons. The password is generated. The host is the database's name on the private network.

A Redis store keeps its data on disk (append-only, written every second) and uses at most 75 percent of its memory limit. When it is full it refuses writes (`noeviction`) instead of dropping keys, which is what a queue or a session store wants. Give it more memory with `db update`.

## Connect from your own machine

A database is private by default: no port is open to the internet. There are two ways in.

**Public access (owner only, Postgres only).** This publishes the database's port on the server at a random high port, and accepts only TLS connections. The certificate is self-signed, so a client that verifies it refuses it, and the string says `sslmode=require`.

```sh
camp db public main --on
camp db psql main
camp db public main --off
```

Turning it on or off restarts the database. `camp db psql main` prints the `psql "..."` command; it does not run it. `camp db get main` shows the address under "From outside". Put a firewall in front if you can, and turn it off when you are done. **Redis is never public** (`db public` fails with the reason `never_public`). There is no MCP tool for public access, on purpose: it opens a port to the internet, so it is done in the dashboard or the CLI.

In the dashboard: the database's page, **Settings**, **Public access**.

**From an app.** Without public access, run the client from an app connected to the database, using the string it was given (`valkey-cli -u "$REDIS_URL"` for Redis).

## Change memory, restart

```sh
camp db update main --memory 512
camp db restart main
```

Both recreate the container on the same volume. The data stays and connections drop for a few seconds. `restart` also takes a `failed` database back to `creating`. For an agent: `update_database` and `restart_database`.

## Delete

```sh
camp db rm main --dry-run
camp db rm main
```

Deleting removes the container, the volume and every row, and the apps attached to it lose it at once. **It cannot be undone**, and there is no copy unless a backup was made. At a terminal you are asked to type the name; with no terminal or with `--json` it needs `--yes`. The dry run names what would be lost. For an agent: `delete_database` (call it with `dry_run` first).

Postgres databases are backed up every day, and can be restored: see [Backups](backups.md). **Redis data is not backed up**: its data is on the service's own disk (append-only, written every second) and a restore starts it empty.

## For agents

- `camp db list --json` and `get_database` give status; poll until `running` after a create, restart or memory change.
- The connection string is a secret. Do not print it into logs you hand to a person.
- Attaching does nothing to a running app until it is deployed again.

UNVERIFIED: the commands above were checked against the CLI's parser and the route and tool descriptions, not run on a live server by this guide's author.
