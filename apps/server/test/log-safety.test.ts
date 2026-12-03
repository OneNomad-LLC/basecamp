import { Writable } from "node:stream";
import Fastify from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { routes } from "@nomad-deploy/schema/routes/registry";
import { createSetupLink } from "../src/auth/setup.ts";
import { createSession } from "../src/auth/sessions.ts";
import { createToken } from "../src/auth/tokens.ts";
import { logError, reasonOf, serverLoggerOptions } from "../src/logger.ts";
import { seedOrganisation, seedUser } from "./db.ts";
import { withTestApp } from "./app.ts";

// A1: a failed insert into a table that holds a hash must never put the query's parameters in the log.
const MARKER_HASH = "$argon2id$v=19$m=19456,t=2,p=1$markersalt$markerhash-must-not-appear";

const lines: string[] = [];
const sink = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
const t = withTestApp({ logger: { ...serverLoggerOptions("debug"), stream: sink } });
const output = () => lines.join("");
// The same pino the HTTP shell builds, made through Fastify because pino itself is not a dependency of this package.
const realLogger = () => Fastify({ logger: { ...serverLoggerOptions("debug"), stream: sink } }).log;
beforeEach(async () => { await t.reset(); lines.length = 0; });

/** Anything a log line could carry from a failed query: the statement, its values, a stored hash. */
function expectNoLeak(text: string) {
  expect(text).not.toMatch(/params/i);
  expect(text).not.toContain("Failed query");
  expect(text).not.toContain("argon2");
  expect(text).not.toContain("insert into");
  expect(text).not.toMatch(/[0-9a-f]{64}/); // a SHA-256 token or session hash
  expect(text).not.toContain("@example.test");
}

/** Real failures, one per table, made by the real functions. Each carries the table's hash as a query parameter. */
const failures: Record<string, () => Promise<unknown>> = {
  user: async () => {
    const org = await seedOrganisation(t.db);
    await seedUser(t.db, org.id, MARKER_HASH, { email: "same@example.test" });
    return seedUser(t.db, org.id, MARKER_HASH, { email: "same@example.test" }); // unique violation
  },
  session: () => createSession(t.db, { userId: "usr_missing", organisationId: "org_missing" }), // foreign key
  token: () => createToken(t.db, { organisationId: "org_missing", userId: "usr_missing", name: "x", scopes: ["deploy"], projectIds: null, expiresAt: null, createdFrom: "api" }),
  setup_link: () => createSetupLink(t.db, { organisationId: "org_missing", createdFrom: "server" }),
};

async function thrownBy(run: () => Promise<unknown>): Promise<unknown> {
  try { await run(); } catch (e) { return e; }
  throw new Error("the statement was expected to fail");
}

describe("the failures are real, and carry what must not be logged", () => {
  it.each(Object.keys(failures))("%s: the thrown error holds the query and its parameters", async (table) => {
    const e = await thrownBy(failures[table]!);
    expect(String((e as Error).message)).toMatch(/params:/);
  });
});

describe.each(Object.keys(failures))("logging a failed insert into %s", (table) => {
  it("logError never emits the query, its parameters or a hash", async () => {
    const e = await thrownBy(failures[table]!);
    const log = realLogger();
    logError(log, e, "request failed", { requestId: "req-1" });
    expect(output()).toContain("request failed");
    expectNoLeak(output());
  });

  it("a stray `{ err }` goes through the logger's serializer and is scrubbed too", async () => {
    const e = await thrownBy(failures[table]!);
    realLogger().error({ err: e }, "stray");
    expectNoLeak(output());
  });

  it("the reason a job logs is free of them", async () => {
    expectNoLeak(reasonOf(await thrownBy(failures[table]!)));
  });
});

it("the HTTP shell's own 500 log has no parameters (setup with an email that already exists)", async () => {
  const org = await seedOrganisation(t.db);
  await seedUser(t.db, org.id, MARKER_HASH, { email: "dup@example.test", isOwner: false });
  const link = await createSetupLink(t.db, { organisationId: org.id, createdFrom: "server" });
  lines.length = 0;
  const res = await t.call(routes.authSetup, {
    headers: { origin: "http://nomad.test" },
    body: { setupToken: link.token, email: "dup@example.test", password: "another-long-password-9" },
  });
  expect(res.statusCode).toBe(500);
  expect(output()).toContain("request failed");
  expectNoLeak(output());
});
