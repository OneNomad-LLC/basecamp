import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { and, eq, lt } from "drizzle-orm";
import { z } from "zod";
import { ApiException, apiError } from "@onenomad/schema/errors";
import { decrypt } from "../crypto.ts";
import { gitConnection, gitInstallation, githubDelivery } from "../db/schema.ts";
import type { Deps } from "../http/deps.ts";
import { visitorKey } from "../firewall/address.ts";
import { createRateLimiter } from "../http/ratelimit.ts";
import { enqueue } from "../jobs/queue.ts";
import { webhookPath } from "./connect.ts";
import { WEBHOOK_JOB_TYPE } from "./webhook.job.ts";

// POST /v1/github/webhook (task 2.10): where GitHub tells this server about pushes, pull requests and installations.
//
// The body is read as bytes and its signature is checked before anything is parsed: HMAC-SHA256 with the connection's webhook secret, compared
// in constant time. GitHub answers within 10 seconds or marks the delivery failed, so this only records the delivery and queues a job
// (webhook.job.ts); the deploys it starts are not waited for.
//   401  no signature, or one that does not match (nothing is logged but the delivery id and the event)
//   400  not JSON, or not the shape GitHub documents for that event
//   202  ignored: an event or action this server does not act on, or an installation it does not know
//   200  `pong` (ping), `duplicate` (a delivery id seen in the last seven days), or `queued`

export const MAX_BODY_BYTES = 5 * 1024 * 1024; // GitHub sends at most 25 MB; a push that large is not one this server needs the whole of
const KEEP_DELIVERIES_MS = 7 * 24 * 60 * 60 * 1000;

const signatureHeader = /^sha256=([0-9a-f]{64})$/;

/** Whether `header` is the HMAC-SHA256 of `body` under `secret`. */
export function validSignature(secret: string, body: Buffer, header: string | undefined): boolean {
  const given = signatureHeader.exec(header ?? "")?.[1];
  if (!given) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(given, "hex"));
}

const repository = z.object({ id: z.number().int(), full_name: z.string() });
const installation = z.object({ id: z.number().int() });
const sender = z.object({ login: z.string() }).nullish();

const push = z.object({ ref: z.string(), after: z.string(), deleted: z.boolean().optional(), repository, installation, sender });
const headRepo = z.object({ id: z.number().int(), full_name: z.string(), fork: z.boolean().optional() }).nullable();
const pullRequest = z.object({
  action: z.string(),
  number: z.number().int(),
  pull_request: z.object({ draft: z.boolean().optional(), head: z.object({ ref: z.string(), sha: z.string(), repo: headRepo }) }),
  repository, installation, sender,
});
const installationEvent = z.object({
  action: z.string(),
  installation: z.object({ id: z.number().int(), account: z.object({ login: z.string(), type: z.string().optional() }).nullable(), repository_selection: z.enum(["all", "selected"]).optional() }),
  sender,
});

const pullRequestActions = ["opened", "reopened", "synchronize", "closed"];
const installationActions = ["created", "deleted"];

const bad = (message: string) => new ApiException(apiError("validation_failed", { reason: "invalid_request", issues: [{ in: "body", path: "", message }] }, { message, hint: "Deliveries come from GitHub; check the webhook of this server's GitHub App." }));

export function registerGithubWebhook(app: FastifyInstance, deps: Deps): void {
  // Its own scope: the raw bytes are this route's, and every other route keeps Fastify's own JSON parser.
  const limit = createRateLimiter(() => deps.clock());
  void app.register(async (scope) => {
    // Before the body is read: an unsigned flood must not cost 5 MiB of memory each. GitHub sends from a few addresses, so this is generous.
    scope.addHook("onRequest", async (request) => { limit({ key: visitorKey(request.ip), max: 300, windowMs: 60_000 }); });
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: MAX_BODY_BYTES }, (_request, body, done) => done(null, body));

    scope.post(webhookPath, async (request, reply) => {
      const header = (name: string) => { const v = request.headers[name]; return typeof v === "string" ? v : undefined; };
      const delivery = header("x-github-delivery");
      const event = header("x-github-event");
      const raw = request.body as Buffer;

      // Which connection signed it: there is one per organisation, and the payload's own installation id is not to be read before this.
      const connections = await deps.db.select({ organisationId: gitConnection.organisationId, id: gitConnection.id, webhookSecret: gitConnection.webhookSecret }).from(gitConnection);
      const signed = connections.find((c) => validSignature(decrypt(c.webhookSecret, deps.key), raw, header("x-hub-signature-256")));
      if (!signed) {
        request.log.warn({ delivery, event }, "A GitHub webhook delivery was refused: its signature is missing or wrong");
        throw new ApiException(apiError("auth_required", undefined, { message: "The delivery's signature is missing or does not match.", hint: "Only GitHub, signing with this server's GitHub App webhook secret, can send here." }));
      }
      if (!delivery || !event) throw bad("A delivery has the X-GitHub-Delivery and X-GitHub-Event headers.");
      if (event === "ping") return reply.code(200).send({ status: "pong" });

      let body: unknown;
      try { body = JSON.parse(raw.toString("utf8")); } catch { throw bad("The body is not JSON."); }
      const parse = <S extends z.ZodType>(schema: S): z.output<S> => {
        const r = schema.safeParse(body);
        if (!r.success) throw bad(`The ${event} payload is not what GitHub documents: ${r.error.issues[0]?.path.join(".") || "body"} ${r.error.issues[0]?.message ?? ""}`.trim());
        return r.data;
      };
      const ignored = () => reply.code(202).send({ status: "ignored" });

      // What webhook.job.ts reads (its schema checks it again); `delivery` and `organisationId` are added when it is queued.
      let job: { event: string; installationId: number; action?: string; [key: string]: unknown };
      if (event === "push") {
        const p = parse(push);
        job = { event, installationId: p.installation.id, repositoryId: p.repository.id, repository: p.repository.full_name, ref: p.ref, after: p.after, deleted: p.deleted ?? false, sender: p.sender?.login ?? null };
      } else if (event === "pull_request") {
        const action = (body as { action?: unknown } | null)?.action;
        if (typeof action !== "string" || !pullRequestActions.includes(action)) return ignored();
        const p = parse(pullRequest);
        job = {
          event, installationId: p.installation.id, repositoryId: p.repository.id, repository: p.repository.full_name, action: p.action, number: p.number,
          head: { ref: p.pull_request.head.ref, sha: p.pull_request.head.sha, repository: p.pull_request.head.repo?.full_name ?? null, fork: !p.pull_request.head.repo || p.pull_request.head.repo.fork === true || p.pull_request.head.repo.id !== p.repository.id },
          sender: p.sender?.login ?? null,
        };
      } else if (event === "installation") {
        const action = (body as { action?: unknown } | null)?.action;
        if (typeof action !== "string" || !installationActions.includes(action)) return ignored();
        const p = parse(installationEvent);
        job = { event, installationId: p.installation.id, action: p.action, account: p.installation.account?.login ?? null, accountType: p.installation.account?.type ?? null, repositorySelection: p.installation.repository_selection ?? "all", sender: p.sender?.login ?? null };
      } else {
        return ignored();
      }

      // An installation this server has not recorded is not its business: the app is public, so strangers install it, and the setup page (not this
      // webhook, not even `created`) is how an install is recorded.
      const [known] = await deps.db.select({ id: gitInstallation.id }).from(gitInstallation)
        .where(and(eq(gitInstallation.connectionId, signed.id), eq(gitInstallation.installationId, job.installationId))).limit(1);
      if (!known) return ignored();

      const queued = await deps.db.transaction(async (tx) => {
        await tx.delete(githubDelivery).where(lt(githubDelivery.createdAt, new Date(deps.clock().getTime() - KEEP_DELIVERIES_MS)));
        const [first] = await tx.insert(githubDelivery).values({ id: delivery, event }).onConflictDoNothing().returning({ id: githubDelivery.id });
        if (!first) return false;
        // One delivery at a time (main.ts): a push and its pull request's event, for the same commit, then build it once.
        await enqueue(tx, { organisationId: signed.organisationId, type: WEBHOOK_JOB_TYPE, payload: { ...job, delivery, organisationId: signed.organisationId }, concurrencyGroup: WEBHOOK_JOB_TYPE, maxAttempts: 3 }); // tried again when GitHub's API fails for a moment (runWebhook)
        return true;
      });
      return reply.code(200).send({ status: queued ? "queued" : "duplicate" });
    });
  });
}

