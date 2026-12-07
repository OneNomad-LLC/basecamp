import type { GithubDetectedService as DetectedService, GithubDetectedVariable as DetectedVariable, GithubFramework } from "@onenomad/schema/entities/git-connection";
import type { RepoFiles } from "./detect.ts";

// What an app needs around it, read from the same files as `detect`: the databases and buckets to create and attach, and the variables
// to set, each with why. Pure, like detect.ts. A suggestion is only that: the import creates what the caller passes back.

export interface Setup { services: DetectedService[]; variables: DetectedVariable[]; notes: string[] }

const join = (dir: string, file: string) => (dir === "." ? file : `${dir}/${file}`);
const COMPOSE = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"];
const ENV_EXAMPLES = [".env.example", ".env.sample", ".env.template", ".env.local.example"];
const PRISMA = "prisma/schema.prisma";

/** The extra files worth reading for `dir`: its compose file, env example and Prisma schema, and the top's compose file when `dir` is a subfolder. */
export function setupFilesToRead(paths: readonly string[], dir: string): string[] {
  const have = new Set(paths);
  const own = [...COMPOSE, ...ENV_EXAMPLES, PRISMA].map((f) => join(dir, f));
  const top = dir === "." ? [] : COMPOSE;
  return [...own, ...top].filter((p) => have.has(p));
}

/** KEY=value lines of an env file, comments and blank lines skipped, quotes taken off the value. */
export function parseEnvExample(text: string): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    // The value is trimmed in code, not by the pattern: `(.*?)\s*$` and `\s+#` take seconds on a line with a long run of spaces.
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (!m) continue;
    const raw = m[2]!.trim().replace(/\s#.*$/, "").trimEnd();
    out.push({ key: m[1]!, value: raw.replace(/^(['"])(.*)\1$/, "$2") });
  }
  return out;
}

const POSTGRES_VARS = ["DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "DB_URL", "PG_URL"];
const REDIS_VARS = ["REDIS_URL", "KV_URL", "VALKEY_URL", "CACHE_URL"];
const APP_URL = /^(?:NEXT_PUBLIC_|PUBLIC_|VITE_)?(?:APP|SITE|BASE|PUBLIC|FRONTEND|WEB)_URL$|^(?:BETTER_AUTH|NEXTAUTH|AUTH)_URL$/;
// Secrets the app makes up for itself. A secret another service hands out (STRIPE_WEBHOOK_SECRET, DISCORD_CLIENT_SECRET) is the person's to provide.
const GENERATED = new Set(["BETTER_AUTH_SECRET", "AUTH_SECRET", "NEXTAUTH_SECRET", "SESSION_SECRET", "JWT_SECRET", "COOKIE_SECRET", "PAYLOAD_SECRET", "SECRET_KEY_BASE", "SECRET_KEY", "APP_KEY", "ENCRYPTION_KEY"]);
const SECRET_NAME = /SECRET|TOKEN|PASSWORD|PRIVATE|_KEY$|_KEY_ID$|API_KEY/;
const PLATFORM = new Set(["PORT", "NODE_ENV", "HOSTNAME"]);
// Example values that are clearly placeholders: not worth offering as a value.
const PLACEHOLDER = /^(?:|changeme|change-me|replace-?me|xxx+|todo|your[-_ ].*|<.*>|\.\.\.|sk_test_.*|sk_live_.*|pk_test_.*|pk_live_.*)$/i;

/** Image names in a compose file, lower case. The patterns here start a line with `[ \t]*`, not `\s*`: that one runs across blank lines, which takes seconds on a file of them. */
const composeImages = (text: string) => [...text.matchAll(/^[ \t]*image:\s*["']?([^\s"'#]+)/gim)].map((m) => m[1]!.toLowerCase());

/** Dependency names of the app's own runtime (dev dependencies left out: a database driver there is usually for tests). */
function runtimeDependencies(text: (f: string) => string | undefined): Set<string> {
  const names = new Set<string>();
  try {
    const pkg = JSON.parse(text("package.json") ?? "{}") as { dependencies?: Record<string, string> };
    for (const k of Object.keys(pkg.dependencies ?? {})) names.add(k);
  } catch { /* detect.ts already says package.json could not be read */ }
  for (const f of ["requirements.txt", "pyproject.toml", "Pipfile"]) {
    for (const m of (text(f) ?? "").matchAll(/^[ \t]*["']?([A-Za-z0-9_.-]+)/gm)) names.add(`py:${m[1]!.toLowerCase()}`);
  }
  for (const m of (text("Gemfile") ?? "").matchAll(/^[ \t]*gem\s+["']([^"']+)["']/gm)) names.add(`rb:${m[1]!}`);
  return names;
}

/** What `dir` (`.` for the top) needs around it. `framework` is detect()'s answer for the same folder. */
export function detectSetup(files: RepoFiles, dir: string, framework: GithubFramework): Setup {
  const text = (f: string) => files.text[join(dir, f)];
  const notes: string[] = [];
  const compose = [...COMPOSE.map((f) => text(f)), ...(dir === "." ? [] : COMPOSE.map((f) => files.text[f]))].filter((t): t is string => t !== undefined).join("\n");
  const images = composeImages(compose);
  const envFile = ENV_EXAMPLES.map((f) => text(f)).find((t) => t !== undefined);
  const env = envFile ? parseEnvExample(envFile) : [];
  const envKeys = new Set(env.map((e) => e.key));
  const deps = runtimeDependencies(text);
  const prisma = text(PRISMA) ?? "";

  const services: DetectedService[] = [];
  const nameFor = (candidates: string[]) => candidates.find((c) => envKeys.has(c)) ?? candidates[0]!;

  // Postgres
  const pg: string[] = [];
  const pgImage = images.find((i) => /(^|\/)(postgres|pgvector|postgis|timescaledb)/.test(i));
  if (pgImage) pg.push(`the compose file runs ${pgImage}`);
  const pgDeps = ["pg", "postgres", "@neondatabase/serverless", "@vercel/postgres", "pg-promise", "slonik", "py:psycopg", "py:psycopg2", "py:psycopg2-binary", "py:asyncpg", "rb:pg"].filter((d) => deps.has(d));
  if (pgDeps.length) pg.push(`it depends on ${pgDeps.map((d) => d.replace(/^(py|rb):/, "")).join(", ")}`);
  if (/provider\s*=\s*"postgres(ql)?"/.test(prisma)) pg.push("its Prisma schema uses PostgreSQL");
  const pgVar = POSTGRES_VARS.find((v) => envKeys.has(v));
  if (pgVar && !pg.length && /postgres/i.test(env.find((e) => e.key === pgVar)!.value)) pg.push(`${pgVar} in the env example is a Postgres address`);
  if (pg.length) {
    const vector = Boolean(pgImage?.includes("pgvector")) || deps.has("pgvector") || deps.has("py:pgvector") || /extensions\s*=\s*\[[^\]]*vector/.test(prisma);
    if (pgImage?.includes("postgis")) notes.push("The compose file runs PostGIS, which Basecamp's databases do not include: the database is plain Postgres.");
    if (pgImage?.includes("timescale")) notes.push("The compose file runs TimescaleDB, which Basecamp's databases do not include: the database is plain Postgres.");
    services.push({ kind: "postgres", variable: nameFor(POSTGRES_VARS), extensions: vector ? ["vector"] : [], because: [...pg, ...(vector ? ["it uses pgvector, so the database comes with the vector extension"] : [])] });
  }

  // Redis
  const rd: string[] = [];
  const rdImage = images.find((i) => /(^|\/)(redis|valkey|keydb|dragonfly)/.test(i));
  if (rdImage) rd.push(`the compose file runs ${rdImage}`);
  const rdDeps = ["ioredis", "redis", "bullmq", "py:redis", "rb:redis"].filter((d) => deps.has(d));
  if (rdDeps.length) rd.push(`it depends on ${rdDeps.map((d) => d.replace(/^(py|rb):/, "")).join(", ")}`);
  if (rd.length) services.push({ kind: "redis", variable: nameFor(REDIS_VARS), extensions: [], because: rd });
  if (deps.has("@upstash/redis") && !rd.length) notes.push("@upstash/redis talks to Upstash over HTTP, not the Redis protocol, so a Basecamp Redis cannot stand in for it without a code change.");

  // Bucket
  const bk: string[] = [];
  const bkImage = images.find((i) => /(^|\/)(minio|seaweedfs|garage|localstack)/.test(i));
  if (bkImage) bk.push(`the compose file runs ${bkImage}`);
  const bucketKey = env.find((e) => e.key.endsWith("_BUCKET") && envKeys.has(e.key.replace(/_BUCKET$/, "_ACCESS_KEY_ID")));
  if (bucketKey) bk.push(`the env example names ${bucketKey.key} with an access key`);
  const s3Deps = ["@aws-sdk/client-s3", "minio", "rb:aws-sdk-s3"].filter((d) => deps.has(d));
  if (s3Deps.length) bk.push(`it depends on ${s3Deps.map((d) => d.replace(/^rb:/, "")).join(", ")}`);
  if (bk.length) services.push({ kind: "bucket", variable: bucketKey ? bucketKey.key.replace(/_BUCKET$/, "") : "S3", extensions: [], because: bk });
  if (deps.has("@vercel/blob")) notes.push("It stores files with @vercel/blob, which works only on Vercel: move that code to an S3 client (a bucket gives the S3_ variables), then attach a bucket.");

  // What Basecamp does not run, from the compose file.
  const unsupported: [RegExp, string][] = [
    [/(^|\/)(mysql|mariadb)/, "MySQL or MariaDB, which Basecamp does not offer: use a database service elsewhere and set its address yourself"],
    [/(^|\/)mongo/, "MongoDB, which Basecamp does not offer: use a database service elsewhere and set its address yourself"],
    [/(^|\/)(mailpit|mailhog|maildev|axllent)/, "a mail catcher for development: in production set the SMTP settings of a real mail service"],
    [/(^|\/)(coturn|instrumentisto\/coturn)/, "a TURN server, which Basecamp does not run: point the app at one elsewhere"],
  ];
  for (const [re, what] of unsupported) if (images.some((i) => re.test(i))) notes.push(`The compose file also runs ${what}.`);

  // Variables
  const covered = new Set<string>();
  for (const s of services) {
    if (s.kind === "bucket") for (const e of env) { if (e.key.startsWith(`${s.variable}_`) || e.key.startsWith("AWS_")) covered.add(e.key); }
    else covered.add(s.variable);
  }
  const variables: DetectedVariable[] = [];
  for (const { key, value } of env) {
    if (covered.has(key) || PLATFORM.has(key) || variables.some((v) => v.key === key)) continue;
    if (APP_URL.test(key)) variables.push({ key, source: "appUrl", value: null, secret: false, because: "the app's own address" });
    else if (GENERATED.has(key)) variables.push({ key, source: "generate", value: null, secret: true, because: "a secret the app makes up for itself: a random one is generated" });
    else variables.push({ key, source: "provide", value: PLACEHOLDER.test(value) ? null : value, secret: SECRET_NAME.test(key), because: "named in the env example" });
  }
  if (framework === "nextjs" && !envKeys.has("NEXT_TELEMETRY_DISABLED")) {
    variables.push({ key: "NEXT_TELEMETRY_DISABLED", source: "default", value: "1", secret: false, because: "keeps Next.js from sending usage data to Vercel during builds" });
  }
  return { services, variables, notes };
}
