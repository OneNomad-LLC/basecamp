import { describe, expect, it } from "vitest";
import { detectSetup, parseEnvExample, setupFilesToRead } from "../src/github/setup.ts";

// What an app needs around it, from its compose file, env example and dependencies: the services to create and the variables to set.

const files = (text: Record<string, string>, extra: string[] = []) => ({ paths: [...Object.keys(text), ...extra], text });

// Shaped like a self-hosted Next.js app: Postgres with pgvector and an S3 store in compose, a mail catcher and a TURN server too.
const COMPOSE = `
services:
  app:
    build: .
    environment:
      DATABASE_URL: postgresql://od:od@postgres:5432/od
  postgres:
    image: pgvector/pgvector:pg17
  storage:
    image: "chrislusf/seaweedfs:4.56"
  mailpit:
    image: axllent/mailpit:v1.20
  turn:
    image: coturn/coturn:4.6
`;
const ENV = `
# Where the app lives
APP_URL=http://localhost:3000
BETTER_AUTH_SECRET=change-me
DATABASE_URL=postgresql://od:od@localhost:5432/od
SMTP_URL=smtp://localhost:1025
STRIPE_SECRET_KEY=sk_test_...
AI_ENABLED=false
S3_ENDPOINT=http://localhost:8333
S3_BUCKET=app
S3_ACCESS_KEY_ID=app
S3_SECRET_ACCESS_KEY=app-secret
PORT=3000
`;

describe("detectSetup", () => {
  it("finds Postgres with pgvector and a bucket, notes what Basecamp does not run, and sorts the variables", () => {
    const s = detectSetup(files({ "docker-compose.yml": COMPOSE, ".env.example": ENV, "package.json": JSON.stringify({ dependencies: { next: "16", pg: "8" }, devDependencies: { ioredis: "5" } }) }), ".", "nextjs");
    expect(s.services.map((x) => [x.kind, x.variable, x.extensions])).toEqual([["postgres", "DATABASE_URL", ["vector"]], ["bucket", "S3", []]]);
    expect(s.services[0]!.because.join(" ")).toMatch(/pgvector\/pgvector:pg17/);
    expect(s.notes.join(" ")).toMatch(/mail catcher/);
    expect(s.notes.join(" ")).toMatch(/TURN server/);
    const by = Object.fromEntries(s.variables.map((v) => [v.key, v]));
    expect(by.APP_URL).toMatchObject({ source: "appUrl", secret: false });
    expect(by.BETTER_AUTH_SECRET).toMatchObject({ source: "generate", secret: true, value: null });
    expect(by.SMTP_URL).toMatchObject({ source: "provide", value: "smtp://localhost:1025", secret: false });
    expect(by.STRIPE_SECRET_KEY).toMatchObject({ source: "provide", value: null, secret: true }); // a placeholder is not offered
    expect(by.AI_ENABLED).toMatchObject({ source: "provide", value: "false" });
    expect(by.NEXT_TELEMETRY_DISABLED).toMatchObject({ source: "default", value: "1" });
    // Given by the services or by the platform: not listed.
    for (const k of ["DATABASE_URL", "S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "PORT"]) expect(by[k]).toBeUndefined();
  });

  it("reads dependencies, keeps the variable name the app already uses, and ignores drivers that are only for tests", () => {
    const s = detectSetup(files({ "package.json": JSON.stringify({ dependencies: { postgres: "3", ioredis: "5", "@aws-sdk/client-s3": "3" }, devDependencies: { pg: "8" } }), ".env.example": "POSTGRES_URL=\nKV_URL=\n" }), ".", "node");
    expect(s.services.map((x) => [x.kind, x.variable])).toEqual([["postgres", "POSTGRES_URL"], ["redis", "KV_URL"], ["bucket", "S3"]]);
    expect(detectSetup(files({ "package.json": JSON.stringify({ devDependencies: { pg: "8" } }) }), ".", "node").services).toEqual([]);
  });

  it("reads Prisma, Python and Ruby, and says what cannot be offered", () => {
    expect(detectSetup(files({ "prisma/schema.prisma": 'datasource db {\n  provider = "postgresql"\n  extensions = [vector]\n}' }), ".", "node").services[0]).toMatchObject({ kind: "postgres", extensions: ["vector"] });
    expect(detectSetup(files({ "requirements.txt": "Django==5\npsycopg[binary]==3\nredis==5\n" }), ".", "python").services.map((x) => x.kind)).toEqual(["postgres", "redis"]);
    expect(detectSetup(files({ Gemfile: "gem 'rails'\ngem 'pg'\n" }), ".", "ruby").services.map((x) => x.kind)).toEqual(["postgres"]);
    const notes = detectSetup(files({ "compose.yaml": "services:\n  db:\n    image: mysql:8\n", "package.json": JSON.stringify({ dependencies: { "@vercel/blob": "1", "@upstash/redis": "1" } }) }), ".", "node").notes.join(" ");
    expect(notes).toMatch(/MySQL/);
    expect(notes).toMatch(/@vercel\/blob/);
    expect(notes).toMatch(/@upstash\/redis/);
  });

  it("uses a bucket's own prefix and reads the top's compose file for a subfolder", () => {
    const s = detectSetup(files({ "docker-compose.yml": "services:\n  s3:\n    image: minio/minio:RELEASE.2025\n", "web/.env.example": "MEDIA_BUCKET=x\nMEDIA_ACCESS_KEY_ID=x\nMEDIA_SECRET_ACCESS_KEY=x\n" }), "web", "node");
    expect(s.services).toMatchObject([{ kind: "bucket", variable: "MEDIA" }]);
    expect(s.variables).toEqual([]);
  });
});

describe("setupFilesToRead and parseEnvExample", () => {
  it("asks for the folder's compose, env example and Prisma schema, and the top's compose for a subfolder", () => {
    const paths = ["docker-compose.yml", "web/.env.example", "web/prisma/schema.prisma", "web/package.json", ".env.example"];
    expect(setupFilesToRead(paths, ".")).toEqual(["docker-compose.yml", ".env.example"]);
    expect(setupFilesToRead(paths, "web")).toEqual(["web/.env.example", "web/prisma/schema.prisma", "docker-compose.yml"]);
  });

  it("reads KEY=value lines, with export, quotes and trailing comments", () => {
    expect(parseEnvExample('# c\nexport A="1"\nB=\'two\' # note\nC=\n  D = x\nnot a line\n')).toEqual([{ key: "A", value: "1" }, { key: "B", value: "two" }, { key: "C", value: "" }, { key: "D", value: "x" }]);
    expect(parseEnvExample("A = one   # note\nB=a b#c  \nC= 'x'  #n # m\n")).toEqual([{ key: "A", value: "one" }, { key: "B", value: "a b#c" }, { key: "C", value: "x" }]);
  });

  it("reads files that are 256 KB of blank lines, or one line with 256 KB of spaces, at once", () => {
    const blank = "\n".repeat(256 * 1024);
    const started = Date.now();
    // The lines that match come first: the slow part was every blank line after the last match.
    const s = detectSetup(files({ "compose.yaml": `  image: postgres:17${blank}`, "requirements.txt": ` redis==5${blank}`, ".env.example": `A=x${" ".repeat(256 * 1024)}y # note${blank}` }), ".", "python");
    expect(s.services.map((x) => x.kind)).toEqual(["postgres", "redis"]);
    expect(detectSetup(files({ Gemfile: `\tgem 'pg'${blank}` }), ".", "ruby").services.map((x) => x.kind)).toEqual(["postgres"]);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
