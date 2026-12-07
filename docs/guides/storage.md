# Storage (buckets)

A bucket holds files for an app through an S3 API, so any S3 library works with it. One storage container (Garage) serves every bucket on the server. The first bucket you make starts it, so the first one takes a minute longer. Buckets belong to the **account**, like [databases](databases.md): one bucket can be connected to apps in several projects, and an app can have several buckets. An account can have 50.

Open **Storage** in the dashboard, or use `camp buckets`. The API is under `/v1/storage/buckets`, and the MCP tools are `list_buckets`, `get_bucket`, `create_bucket`, `update_bucket`, `attach_bucket`, `detach_bucket`, `delete_bucket` and `list_objects`.

Who may do what:

- **Create, change, delete a bucket:** the owner. A token needs the `deploy` scope, and `delete` to delete.
- **Connect and disconnect an app:** a developer of the app's project (a token: `deploy`). The owner connects any bucket; anyone else connects only one that is already connected to a project they belong to, so the first connection of a new bucket is the owner's.
- **See a bucket's access keys:** the owner, a project admin of a connected project, or a token with `secrets:read`. For anyone else `credentials` is null.
- **Browse and download files:** the owner and members of a connected project. **Upload:** the owner or a developer of a connected project. **Delete a file:** the owner or a project admin of a connected project.

## Create a bucket

```sh
camp buckets create uploads
camp buckets create assets --public --max-size 500
camp buckets create uploads --dry-run
```

- The name is lowercase letters, digits and dashes, unique in the account.
- A bucket is **private** unless you pass `--public`.
- `--max-size` is the most it may hold, in MiB. Uploads past it are refused. The default is no limit.

The bucket is `creating` for a few seconds, then `running`: check with `camp buckets list` or `camp buckets get uploads`. In the dashboard: **Storage**, **Create Storage**, **Bucket**. For an agent: `create_bucket`.

## Connect it to an app

```sh
camp buckets attach uploads --app web --project shop
camp buckets attach media --app web --project shop --as MEDIA --environments production
```

This makes an access key for that app alone, with read and write on that bucket only. The app gets these variables **from its next deploy** (deploy again):

| Variable | What it holds |
|---|---|
| `S3_ENDPOINT` | the storage's public address |
| `S3_REGION` | `garage` |
| `S3_BUCKET` | the platform's name for the bucket (it starts with `nd-`), not the name you chose |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | the app's key (always secrets) |
| `S3_FORCE_PATH_STYLE` | `true` |
| `S3_PUBLIC_URL` | only for a public bucket: the address that serves its files |

Things to know:

- The variables are for the running container only, never a build. A variable you set yourself with the same name wins. `--not-secret` makes the endpoint, region and bucket name plain variables; the keys are always secrets.
- `--as MEDIA` changes the prefix, so a second bucket gives `MEDIA_ENDPOINT`, `MEDIA_BUCKET` and so on. An app with two buckets needs two prefixes.
- With the default prefix `S3` only, the app also gets `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and `AWS_ENDPOINT_URL_S3`, for libraries that read those, and only if the app sets no `AWS_*` variable of its own.
- **Previews share the production bucket.**
- The endpoint is `s3.<your domain>` on a server installed with a domain, or an `s3.<address>.sslip.io` name on an IP install, with its own certificate. It is the public one, so an address your app signs works in a browser too.
- The bucket's CORS rule is set to allow the dashboard and the production and preview addresses (and verified custom domains) of the connected apps, so a page of the app can upload to a signed address.

Use path-style addressing: files are at `endpoint/bucket/key`. Virtual-hosted style (`bucket.endpoint`) does not work.

```js
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT, region: process.env.S3_REGION, forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
});
await s3.send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: "hello.txt", Body: "hi" }));
```

Disconnect with `camp buckets detach uploads --app web --project shop`. The app's key is deleted, so **the running version loses access at once**, and the variables go from the next deploy. The files stay. In the dashboard: the bucket's page, connected projects. For an agent: `attach_bucket`, `detach_bucket`.

## See it, change it

```sh
camp buckets get uploads
camp buckets update uploads --max-size 2000
camp buckets update uploads --no-limit
camp buckets update uploads --public
camp buckets update uploads --private
```

`buckets get` shows the endpoint, the region, the bucket's name there, how many files it holds and how big they are, who it is connected to and, if you may read secrets, the access keys. For an agent: `get_bucket` and `update_bucket` (call `update_bucket` with `dry_run` before making a bucket public).

## Public access

`--public` makes **every** object in the bucket readable by anyone who knows its address, `<S3_PUBLIC_URL>/<key>`. It is all or nothing for the whole bucket: there is no listing, no per-folder setting and no way to make one file private. Do not put anything private in a public bucket. `--private` closes it again at once. Connected apps get or lose `S3_PUBLIC_URL` from their next deploy.

## Browse the files

- **Dashboard:** open the bucket's page. It lists one folder at a time, uploads, downloads and deletes. A browser sends an upload straight to the storage with a signed address that is valid for 15 minutes, which is why the CORS rule above matters.
- **MCP:** `list_objects` lists a folder (`prefix`, `limit`, `cursor`). There is no tool to upload, download or delete a file, on purpose.
- **CLI:** there are no commands for single files. Use an S3 library or tool with the variables above (`camp buckets get uploads` shows the keys to those who may read them).
- **API:** `GET /v1/storage/buckets/{bucket}/objects` lists, and `.../objects/download` and `.../objects/upload` answer a signed address (15 minutes). Deleting a file cannot be undone; its dry run says how large it is.

## Delete

```sh
camp buckets rm uploads --dry-run
camp buckets rm uploads
camp buckets rm uploads --force --yes
```

This deletes the bucket and every file in it. **It cannot be undone**, and there is no copy unless a backup was taken. It is refused while apps are connected unless you pass `--force`, which cuts their keys at once. The dry run says how many files and how much data would go. At a terminal you are asked to type the name; with no terminal or `--json` it needs `--yes`. For an agent: `delete_bucket`.

## Backups

The storage is backed up as a **mirror**: one copy of every bucket's files, kept up to date at the daily backup time, and copied off the server if you set up an off-server target. It keeps no history, so a file deleted by mistake is gone from the backup after the next daily run. See [Backups](backups.md).

UNVERIFIED: the commands above were checked against the CLI's parser and the route and tool descriptions, not run on a live server by this guide's author.
