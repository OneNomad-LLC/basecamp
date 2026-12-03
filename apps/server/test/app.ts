import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll } from "vitest";
import { fillPath, type Route, type RouteBody, type RouteParams, type RouteQuery } from "@nomad-deploy/schema/routes/define";
import { createSession } from "../src/auth/sessions.ts";
import { createToken } from "../src/auth/tokens.ts";
import type { Db } from "../src/db/client.ts";
import { cookieSettings } from "../src/http/cookie.ts";
import type { Config, Deps } from "../src/http/deps.ts";
import { createServer, type ServerOptions } from "../src/http/server.ts";
import { seedOrganisation, seedUser, withTestDb, type TestDb } from "./db.ts";

// For endpoint tests. One throwaway Postgres and one server per test file:
//
//   const t = withTestApp();
//   beforeEach(() => t.reset());
//   it("...", async () => {
//     const owner = await t.signedInOwner();
//     const res = await t.app.inject({ method: "GET", url: "/v1/auth/me", headers: owner.headers });
//   });
//
// Requests go through Fastify's inject: no real port. Use `t.listen()` only for streams.

export const TEST_BASE_URL = "http://nomad.test";

export interface Credentials {
  userId: string;
  organisationId: string;
  /** Headers to pass to inject. */
  headers: Record<string, string>;
}
export interface SignedIn extends Credentials {
  /** The `cookie` header value, `name=value`. */
  cookie: string;
}
export interface WithToken extends Credentials {
  tokenId: string;
  /** The raw secret, `ndt_...`. */
  secret: string;
}

export interface TestApp extends TestDb {
  readonly app: FastifyInstance;
  readonly deps: Deps;
  /** Sign in as a person: seeds a user (the owner by default, in a new organisation unless one is given) and a session. */
  signedIn(opts?: { organisationId?: string; isOwner?: boolean; email?: string }): Promise<SignedIn>;
  /** `signedIn()` as the owner of a new organisation. */
  signedInOwner(): Promise<SignedIn>;
  /** A token for an existing user. Defaults: the default scopes, every project, `createdFrom: "api"`. */
  tokenFor(user: { userId: string; organisationId: string }, opts?: { scopes?: string[]; projectIds?: string[] | null; name?: string }): Promise<WithToken>;
  /** Calls a contract route, filling the path, query and body, and signing the request as `as`. */
  call<R extends Route>(route: R, req: {
    as?: Credentials;
    params?: RouteParams<R>;
    query?: RouteQuery<R>;
    body?: RouteBody<R>;
    headers?: Record<string, string>;
  }): Promise<LightMyRequestResponse>;
  /** Starts listening on a free local port and returns the base URL. For streams; closed with the server. */
  listen(): Promise<string>;
}

export interface TestAppOptions extends ServerOptions {
  config?: Partial<Config>;
}

export function withTestApp(options: TestAppOptions = {}): TestApp {
  const t = withTestDb();
  let app: FastifyInstance | undefined;
  let deps: Deps | undefined;
  const ready = () => {
    if (!app || !deps) throw new Error("withTestApp: the server is only available inside tests and hooks");
    return { app, deps };
  };

  beforeAll(async () => {
    deps = {
      db: t.db as Db,
      key: randomBytes(32),
      clock: () => new Date(),
      config: {
        dataDir: mkdtempSync(join(tmpdir(), "nd-test-")),
        publicBaseUrl: TEST_BASE_URL,
        caddyAdminUrl: "http://127.0.0.1:1",
        cookie: cookieSettings(TEST_BASE_URL),
        maxUploadBytes: 5 * 1024 * 1024,
        trustProxy: false,
        sseHeartbeatMs: 15_000,
        version: "0.0.0-test",
        ...options.config,
      },
    };
    app = await createServer(deps, { apiDir: options.apiDir, logger: options.logger });
  });
  afterAll(async () => { await app?.close(); });

  const self: TestApp = {
    get db() { return t.db; },
    get url() { return t.url; },
    reset: () => t.reset(),
    get app() { return ready().app; },
    get deps() { return ready().deps; },

    async signedIn(opts = {}) {
      const { deps } = ready();
      const organisationId = opts.organisationId ?? (await seedOrganisation(t.db)).id;
      const user = await seedUser(t.db, organisationId, "not-a-real-hash", { isOwner: opts.isOwner ?? true, email: opts.email });
      const s = await createSession(t.db, { userId: user.id, organisationId });
      const cookie = `${deps.config.cookie.name}=${s.token}`;
      // `origin` is what a browser sends on its own; without it the cross-site check refuses state changes.
      return { userId: user.id, organisationId, cookie, headers: { cookie, origin: TEST_BASE_URL } };
    },
    signedInOwner: () => self.signedIn(),

    async tokenFor(user, opts = {}) {
      const created = await createToken(t.db, {
        organisationId: user.organisationId, userId: user.userId, name: opts.name ?? "test token",
        scopes: opts.scopes ?? ["deploy", "logs:read", "rollback"], projectIds: opts.projectIds ?? null,
        expiresAt: null, createdFrom: "api",
      });
      return { ...user, tokenId: created.id, secret: created.secret, headers: { authorization: `Bearer ${created.secret}` } };
    },

    async call(route, req) {
      const { app } = ready();
      const params = (req.params ?? {}) as Record<string, string>;
      const inject: InjectOptions = {
        method: route.method,
        url: fillPath(route.path, params),
        query: (req.query ?? {}) as Record<string, string>,
        headers: { ...req.as?.headers, ...req.headers },
        ...(req.body === undefined ? {} : { payload: req.body as object }),
      };
      return app.inject(inject);
    },

    async listen() {
      return ready().app.listen({ host: "127.0.0.1", port: 0 });
    },
  };
  return self;
}
